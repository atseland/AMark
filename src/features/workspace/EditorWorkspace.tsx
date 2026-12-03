import { useDocuments } from "../../stores/documents";
import { DocEditor } from "../editor/DocEditor";
import { DOC_PANEL_ID, docTabId } from "./TabStrip";
import { Welcome } from "./Welcome";

/** The editors of the open documents, one of them on screen; the welcome screen without any. */
export function EditorWorkspace() {
  const docs = useDocuments((s) => s.docs);
  const activeId = useDocuments((s) => s.activeId);

  return (
    <div id={DOC_PANEL_ID} role={docs.length ? "tabpanel" : undefined} aria-labelledby={activeId ? docTabId(activeId) : undefined} className="doc-surface flex min-h-0 min-w-0 flex-1 flex-col">
      {docs.length === 0 && <Welcome />}
      {docs.map((d) =>
        d.status === "ready" ? (
          <DocEditor key={d.id} doc={d} active={d.id === activeId} />
        ) : d.id === activeId ? (
          <div key={d.id} className="flex flex-1 items-center justify-center text-faint">
            Loading…
          </div>
        ) : null,
      )}
    </div>
  );
}
