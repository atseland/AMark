import { flushEditors, getEditor } from "../editor/formatCommands";
import { useDocuments } from "../../stores/documents";
import type { Lane } from "./lanes";
import { merge3 } from "./merge3";
import { withOrigin } from "./origin";

/**
 * Replace a document's text through its editor (one undoable step) attributing the change to
 * `lane`. Falls back to the store when no editor is mounted (the editor catches up when shown).
 */
export function applyThroughEditor(docId: string, text: string, lane: Lane): void {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d || d.text === text) return;
  withOrigin(lane, () => {
    const handle = getEditor(docId, d.view) ?? getEditor(docId, d.view === "formatted" ? "source" : "formatted");
    if (handle) handle.applyText(text);
    // The editor reports through onChange; if it did not (not mounted, or it normalised to the same
    // text), make sure the store has the text.
    const cur = useDocuments.getState().docs.find((x) => x.id === docId);
    if (cur && cur.text !== text && !handle) useDocuments.getState().setText(docId, text);
  });
}

/**
 * An Undo offer's way back: the text was `after` when the offer was made and goes back to `before`,
 * keeping what changed since (a three-way merge); `refusal` when that cannot be done.
 */
export function putBack(docId: string, after: string, before: string, refusal: string): void {
  flushEditors(docId);
  const cur = useDocuments.getState().docs.find((x) => x.id === docId)?.text;
  if (cur === undefined) return;
  const back = cur === after ? ({ ok: true, text: before } as const) : merge3(after, cur, before);
  if (!back.ok) throw new Error(refusal);
  // Not yours (round 7): what comes back gets the writer the record proves for it, else Writer not
  // known, as an editor Undo (rule U).
  applyThroughEditor(docId, back.text, "unknown");
}
