/** The bar of an old version being read (board A10), where the review or formatting bar stands. */
import { Icon } from "../../components/Icon";
import { errorMessage } from "../../lib/ipc";
import type { Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { setBaselineToGitRef } from "../git/actions";
import { leaveVersion } from "./VersionPane";
import { restoreText, restoreVersion, setBaselineFromVersion, useVersions, versionLabel } from "./store";

export const versionTime = (iso: string) => {
  const d = new Date(iso);
  const clock = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? clock : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${clock}`;
};

export function VersionBar({ doc }: { doc: Doc }) {
  const v = useVersions((s) => s.viewing[doc.id]);
  if (!v) return null;
  const { snapshot, git } = v;
  const notify = (m: string, kind?: "error") => useUi.getState().notify(m, kind);
  const fail = (e: unknown) => notify(errorMessage(e), "error");
  const restore = () => (git ? restoreText(doc.id, snapshot.content) : restoreVersion(doc.id, snapshot.id)).then(() => notify("Version restored (undo with ⌘Z)"), fail);
  const compare = async () => {
    try {
      if (git) await setBaselineToGitRef(doc.id, git.hash);
      else setBaselineFromVersion(doc.id, snapshot);
      leaveVersion(doc);
    } catch (e) {
      fail(e);
    }
  };
  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-selected px-3 py-1.5 text-[12px]" data-testid="version-bar" role="group" aria-label="Viewing an old version">
      <Icon name="history" size={14} className="shrink-0" />
      <b className="min-w-0 truncate">Viewing “{versionLabel(snapshot)}”</b>
      <span className="min-w-0 text-faint">{versionTime(snapshot.inserted_at)} · read only · differences from the current text are marked</span>
      <span className="flex-1" />
      <button type="button" className="am-btn !h-7" data-testid="version-restore" disabled={git?.lossy === true} title={git?.lossy ? "This version is not valid UTF-8 text and cannot be restored" : "Replace the current text with this version (the current text is kept as a version)"} onClick={() => void restore()}>
        Restore this
      </button>
      <button type="button" className="am-btn !h-7" data-testid="version-compare" disabled={git?.lossy === true} onClick={() => void compare()}>
        Compare with this in review
      </button>
      <button type="button" className="am-btn am-btn-primary !h-7" data-testid="version-back" aria-keyshortcuts="Escape" onClick={() => leaveVersion(doc)}>
        Back to document <kbd className="am-kbd">Esc</kbd>
      </button>
    </div>
  );
}
