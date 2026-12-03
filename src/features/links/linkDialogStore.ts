import { create } from "zustand";
import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { getEditor } from "../editor/formatCommands";
import type { LinkTarget, LinkValue } from "./linkEdit";

interface LinkDialogState {
  open: { docId: string; target: LinkTarget } | null;
  /** Reads the selection of the document's view and asks for the link. */
  show: (docId: string) => void;
  hide: () => void;
  /** Writes it into the document. Throws with words for the dialog when it cannot. */
  apply: (value: LinkValue) => void;
}

function editorOf(docId: string) {
  const doc = useDocuments.getState().docs.find((d) => d.id === docId);
  return doc ? getEditor(docId, doc.view) : undefined;
}

export const useLinkDialog = create<LinkDialogState>((set, get) => ({
  open: null,
  show: (docId) => {
    const editor = editorOf(docId);
    if (!editor?.linkAtSelection) return;
    const target = editor.linkAtSelection();
    if (!target) return useUi.getState().notify("A link goes inside one paragraph, outside code blocks.");
    set({ open: { docId, target } });
  },
  hide: () => set({ open: null }),
  apply: (value) => {
    const open = get().open;
    if (!open) return;
    if (!editorOf(open.docId)?.setLink?.(open.target, value)) throw new Error("The text changed while this was open. Close and try again.");
    set({ open: null });
  },
}));
