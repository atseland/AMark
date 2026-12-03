import { useDocuments } from "../../stores/documents";
import { WaitingStrip } from "../chat/WaitingStrip";
import { DocEditor } from "../editor/DocEditor";
import { DOC_PANEL_ID, docTabId, TabStrip } from "./TabStrip";
import { Toolbar } from "./Toolbar";
import { FindPanel } from "../find/FindPanel";
import { Welcome } from "./Welcome";

export function EditorWorkspace() {
  const docs = useDocuments((s) => s.docs);
  const activeId = useDocuments((s) => s.activeId);

  return (
    <div className="flex h-full min-w-0 flex-col bg-bg">
      <TabStrip />
      <Toolbar />
      <WaitingStrip />
      <FindPanel />
      <div id={DOC_PANEL_ID} role={docs.length ? "tabpanel" : undefined} aria-labelledby={activeId ? docTabId(activeId) : undefined} className="doc-surface flex min-h-0 flex-1 flex-col">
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
    </div>
  );
}
