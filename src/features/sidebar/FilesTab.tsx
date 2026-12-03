import { ask } from "@tauri-apps/plugin-dialog";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { basename, dirname } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { ipc } from "../../lib/ipc";
import { newFile } from "./fileActions";
import { FileTree } from "./FileTree";
import { runCommand } from "../../app/commands";
import { ChangedFiles } from "../git/ChangedFiles";

function Section({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className="pb-2" aria-label={title}>
      <div className="flex items-center px-3 pt-2 pb-1 text-[11px] uppercase tracking-wide text-faint">
        <h3 className="flex-1">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A recent item or draft. Its remove button shows on hover and focus, and is always there for the keyboard. */
function Row({ label, hint, onClick, onRemove, removeLabel }: { label: string; hint?: string; onClick: () => void; onRemove: () => void; removeLabel: string }) {
  return (
    <div className="group flex items-center px-1.5">
      <button type="button" onClick={onClick} title={hint} className="min-w-0 flex-1 truncate rounded px-1.5 py-[3px] text-left text-[12.5px] hover:bg-hover">
        {label}
      </button>
      <button
        type="button"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-hover hover:text-fg focus-visible:opacity-100"
        onClick={onRemove}
        aria-label={removeLabel}
        title={removeLabel}
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  );
}

export function FilesTab() {
  const { folder, tree, truncated, loading, recentFolders, recentFiles, drafts } = useFolder();
  const openFolder = useFolder((s) => s.openFolder);
  const closeFolder = useFolder((s) => s.closeFolder);
  const refreshTree = useFolder((s) => s.refreshTree);
  const loadRecents = useFolder((s) => s.loadRecents);
  const openFile = useDocuments((s) => s.openFile);
  const openDraft = useDocuments((s) => s.openDraft);
  const openDocs = useDocuments((s) => s.docs);

  const draftsClosed = drafts.filter((d) => !openDocs.some((o) => o.id === d.id));
  const deleteDraft = async (id: string, title: string) => {
    // A draft is nowhere else: removing it from this list deletes it.
    const ok = await ask(`Delete the draft “${title}”? It cannot be brought back.`, { title: "Delete draft", kind: "warning", okLabel: "Delete" });
    if (ok) await ipc.draftDelete(id).then(loadRecents);
  };

  return (
    <div>
      {folder && tree ? (
        <>
          <div className="flex h-8 items-center gap-1 px-2">
            <Icon name="folder" size={14} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" title={folder}>
              {basename(folder)}
            </span>
            <IconButton icon="newFile" title="New file" onClick={() => void newFile(folder)} />
            <IconButton icon="refresh" title="Refresh file list" onClick={() => void refreshTree()} />
            <IconButton icon="close" title="Close folder" onClick={closeFolder} />
          </div>
          <ChangedFiles />
          <FileTree root={tree} />
          {truncated && <p className="px-3 py-2 text-[11.5px] text-faint">Showing the first files only: this folder is very large.</p>}
        </>
      ) : (
        <div className="px-3 pt-3">
          <button
            type="button"
            onClick={() => runCommand("open_folder")}
            disabled={loading}
            className="w-full rounded-md border border-control bg-bg py-1.5 text-[12.5px] hover:bg-hover"
          >
            Open folder…
          </button>
        </div>
      )}

      {!folder && recentFolders.length > 0 && (
        <Section
          title="Recent folders"
          action={
            <button type="button" aria-label="Clear recent folders" className="normal-case hover:text-fg" onClick={() => void ipc.recentsClear("folder").then(loadRecents)}>
              Clear
            </button>
          }
        >
          {recentFolders.map((r) => (
            <Row
              key={r.path}
              label={basename(r.path)}
              hint={r.path}
              removeLabel={`Remove ${basename(r.path)} from recent folders`}
              onClick={() => void openFolder(r.path)}
              onRemove={() => void ipc.recentsRemove(r.path).then(loadRecents)}
            />
          ))}
        </Section>
      )}
      {recentFiles.length > 0 && (
        <Section title="Recent files">
          {recentFiles.slice(0, folder ? 5 : 8).map((r) => (
            <Row
              key={r.path}
              label={basename(r.path)}
              hint={`${dirname(r.path)}/`}
              removeLabel={`Remove ${basename(r.path)} from recent files`}
              onClick={() => void openFile(r.path)}
              onRemove={() => void ipc.recentsRemove(r.path).then(loadRecents)}
            />
          ))}
        </Section>
      )}
      {draftsClosed.length > 0 && (
        <Section title="Drafts">
          {draftsClosed.map((d) => {
            const title = d.raw.trim().split("\n")[0]?.replace(/^#+\s*/, "").slice(0, 40) || "Untitled";
            return <Row key={d.id} label={title} removeLabel={`Delete draft ${title}`} onClick={() => void openDraft(d.id)} onRemove={() => void deleteDraft(d.id, title)} />;
          })}
        </Section>
      )}
    </div>
  );
}
