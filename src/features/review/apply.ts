import { getEditor } from "../editor/formatCommands";
import { useDocuments } from "../../stores/documents";
import type { Lane } from "./lanes";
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
