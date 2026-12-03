/** The editor column with nothing open: what this is, how to start, and the way back to recent work. */
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon, type IconName } from "../../components/Icon";
import { basename, dirname } from "../../lib/paths";
import type { Recent } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useLayout } from "../../stores/layout";
import { focusPanel } from "../layout/focusCycle";
import { useWaitingFiles } from "../review/toReview";
import { WaitingWelcome } from "./Waiting";

const key = (id: string) => formatKey(mainKey(id));
const SHOWN = 5;

function Start({ command, label, primary }: { command: string; label: string; primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => runCommand(command)}
      className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-[13px] ${primary ? "border-transparent bg-primary font-medium text-primary-fg" : "border-control hover:bg-hover"}`}
    >
      {label}
      <kbd className={`font-sans text-[12px] ${primary ? "" : "text-faint"}`}>{key(command)}</kbd>
    </button>
  );
}

function Recents({ title, icon, items, open }: { title: string; icon: IconName; items: Recent[]; open: (path: string) => void }) {
  if (!items.length) return null;
  return (
    <section className="min-w-[min(14rem,100%)] flex-1" aria-label={title}>
      <h2 className="mb-1 px-2 text-[12px] tracking-wide text-faint uppercase">{title}</h2>
      <ul>
        {items.slice(0, SHOWN).map((r) => (
          <li key={r.path}>
            <button type="button" className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[13px] hover:bg-hover" title={r.path} onClick={() => open(r.path)}>
              <Icon name={icon} size={14} className="shrink-0 text-muted" />
              <span className="max-w-[75%] shrink-0 truncate">{basename(r.path)}</span>
              <span className="min-w-0 truncate text-[12px] text-faint">{basename(dirname(r.path))}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Link({ icon, label, command, onClick }: { icon: IconName; label: string; command: string; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[13px] hover:bg-hover">
        <Icon name={icon} size={14} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <kbd className="shrink-0 font-sans text-[12px] text-faint">{key(command)}</kbd>
      </button>
    </li>
  );
}

/** Shows a tenant of the pane (it may already be there) and puts the keyboard in it. */
function reveal(panel: "browser" | "chat") {
  useLayout.getState().setVisible(panel, true);
  setTimeout(() => focusPanel("pane"), 80);
}

export function Welcome() {
  const recentFiles = useFolder((s) => s.recentFiles);
  const recentFolders = useFolder((s) => s.recentFolders);
  const openFile = useDocuments((s) => s.openFile);
  const openFolder = useFolder((s) => s.openFolder);
  const folder = useFolder((s) => s.folder);
  const waiting = useWaitingFiles();
  if (folder && waiting.length) return <WaitingWelcome files={waiting} />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="welcome">
      {/* `m-auto` centres without cutting the top off when the column is shorter than this. */}
      <div className="flex min-h-full">
        <div className="m-auto w-full max-w-[36rem] px-6 py-8">
          <h1 className="text-[22px] font-semibold text-heading">AMark</h1>
          <p className="mt-1 text-[13.5px] text-muted">A Markdown editor with a browser and an agent next to your documents.</p>
          <div className="mt-5 flex flex-wrap gap-2">
            <Start command="new_draft" label="New draft" primary />
            <Start command="open_file" label="Open file…" />
            <Start command="open_folder" label="Open folder…" />
          </div>
          {(recentFiles.length > 0 || recentFolders.length > 0) && (
            <div className="mt-6 flex flex-wrap items-start gap-x-4 gap-y-4 -mx-2">
              <Recents title="Recent folders" icon="folder" items={recentFolders} open={(p) => void openFolder(p)} />
              <Recents title="Recent files" icon="file" items={recentFiles} open={(p) => void openFile(p)} />
            </div>
          )}
          <ul className="mt-6 -mx-2 border-t border-line pt-3">
            <Link icon="globe" label="Open the browser" command="toggle_browser" onClick={() => reveal("browser")} />
            <Link icon="chat" label="Chat with an agent" command="toggle_chat" onClick={() => reveal("chat")} />
            <Link icon="list" label="Keyboard shortcuts" command="shortcuts" onClick={() => runCommand("shortcuts")} />
          </ul>
        </div>
      </div>
    </div>
  );
}
