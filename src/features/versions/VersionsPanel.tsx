/**
 * The Versions view of the side panel: saved versions of the open file (with "Save version"), and
 * below them where the file stands in git and the commits that touched it.
 */
import { useEffect, useRef, useState } from "react";
import { formatKey, mainKey } from "../../app/keymap";
import { InlineConfirm } from "../../components/InlineConfirm";
import { basename } from "../../lib/paths";
import { errorMessage, reviewIpc, type SnapshotMeta } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { GitFile } from "../git/GitFile";
import { GitHistory } from "../git/GitHistory";
import { GitOffLine } from "../git/GitOffLine";
import { useReview } from "../review/store";
import { FIRST_OPENED } from "../review/service";
import { deleteVersion, loadVersions, renameVersion, restoreVersion, saveVersion, setBaselineFromVersion, showVersion, useVersions, versionLabel } from "./store";

function fail(e: unknown) {
  useUi.getState().notify(errorMessage(e), "error");
}

const action = "min-h-6 rounded px-1 hover:bg-hover";

function VersionRow({ docId, path, m, isBaseline, isViewed }: { docId: string; path: string; m: SnapshotMeta; isBaseline: boolean; isViewed: boolean }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [name, setName] = useState(m.name ?? "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  const commit = () => {
    setEditing(false);
    if ((m.name ?? "") !== name.trim()) void renameVersion(path, m.id, name).catch(fail);
  };
  const when = new Date(m.inserted_at);
  const clock = when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const time = `${when.toLocaleDateString()} ${clock}`;
  const today = when.toDateString() === new Date().toDateString();
  return (
    <div className={`group am-card px-2.5 py-2 ${isViewed ? "am-card-on" : ""}`} data-testid="version-row" data-version-id={m.id}>
      <div className="flex items-baseline gap-2">
        {editing ? (
          <input
            ref={input}
            value={name}
            aria-label="Version name"
            onChange={(e) => setName(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") setEditing(false);
            }}
            placeholder="Name this version"
            className="min-w-0 flex-1 rounded border border-accent bg-bg px-1 text-[12px] outline-none"
          />
        ) : (
          <button className="min-w-0 flex-1 truncate text-left text-[12px] font-semibold text-fg hover:underline" title={versionLabel(m)} onClick={() => void showVersion(docId, m.id).catch(fail)}>
            {versionLabel(m)}
          </button>
        )}
        <span className="shrink-0 text-[12px] font-semibold tabular-nums" title={`${time} · ${(m.size / 1024).toFixed(1)} KB`}>
          {today ? clock : when.toLocaleDateString([], { day: "numeric", month: "short" })}
        </span>
      </div>
      {/* A named copy still says why it was made. */}
      {m.name && m.cause !== "manual" && <div className="text-[12px] text-faint">{versionLabel({ ...m, name: null })}</div>}
      {(isViewed || isBaseline) && (
        <div className="mt-1 flex flex-wrap gap-1">
          {isViewed && <span className="am-tag">viewing</span>}
          {isBaseline && <span className="am-tag">review compares with this</span>}
        </div>
      )}
      {deleting ? (
        <InlineConfirm
          testId="version-delete-confirm"
          question={`Delete “${versionLabel(m)}” from ${time}? This cannot be undone.`}
          confirm="Delete version"
          onCancel={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            void deleteVersion(path, m.id).then(() => useUi.getState().notify("Version deleted."), fail);
          }}
        />
      ) : (
        <div className="-mx-1 mt-1 flex flex-wrap gap-x-1 text-[12px]">
          <button className={action} onClick={() => void showVersion(docId, m.id).catch(fail)}>
            View
          </button>
          <button
            className={action}
            title="Put this text back (the current text is saved as a version first)"
            onClick={() => void restoreVersion(docId, m.id).then(() => useUi.getState().notify("Version restored (undo with ⌘Z)"), fail)}
          >
            Restore
          </button>
          <button
            className={action}
            title="Review the changes since this version"
            onClick={() =>
              void reviewIpc.snapshotGet(m.id).then((s) => {
                setBaselineFromVersion(docId, { id: s.id, name: s.name, content: s.content });
                useUi.getState().notify("The review now compares with this version.");
              }, fail)
            }
          >
            Compare with this
          </button>
          <button className={action} onClick={() => setEditing(true)}>
            Rename
          </button>
          {/* Apart from the others: the one action here that cannot be taken back. */}
          <button className={`${action} text-danger`} data-testid="version-delete" onClick={() => setDeleting(true)}>
            Delete…
          </button>
        </div>
      )}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="px-2.5 py-4 text-center text-[12px] text-faint">{children}</div>;
}

export function VersionsPanel() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const path = doc?.kind === "file" ? doc.path : null;
  const list = useVersions((s) => (path ? s.byPath[path] : undefined));
  const viewed = useVersions((s) => (doc ? s.viewing[doc.id]?.snapshot.id : undefined));
  const review = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const [name, setName] = useState("");
  useEffect(() => {
    if (path) void loadVersions(path).catch(() => undefined);
  }, [path, doc?.savedText]);
  const save = () => {
    if (!doc) return;
    void saveVersion(doc.id, name).then(() => {
      setName("");
      useUi.getState().notify("Version saved");
    }, fail);
  };
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="versions-panel">
      <div className="flex h-9 shrink-0 items-center gap-2 px-2.5 text-[12px] font-semibold">
        <h2>Versions</h2>
        <span className="min-w-0 flex-1 truncate text-right font-mono text-[12px] font-normal text-faint" title={path ?? undefined}>
          {path ? basename(path) : ""}
        </span>
      </div>
      {!doc || !path ? (
        <Empty>{doc ? "Save this draft as a file to keep versions." : "Open a document to see its versions."}</Empty>
      ) : (
        <>
          <div className="mx-2.5 mb-2 flex shrink-0 flex-wrap items-center gap-1.5">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && save()}
              placeholder="Name (optional)"
              aria-label="Name of the new version (optional)"
              className="h-7 min-w-[7rem] flex-1 rounded-md border border-control bg-bg px-2 text-[12px] outline-none focus:border-accent"
            />
            <button type="button" className="am-btn am-btn-primary" onClick={save}>
              Save version <kbd className="rounded-[3px] border border-current px-0.5 font-sans text-[12px]">{formatKey(mainKey("save"))}</kbd>
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <GitOffLine path={path} />
            {list && list.length === 0 && <Empty>No versions yet. ⌘S saves one; the file itself saves as you type.</Empty>}
            <div className="flex flex-col gap-2 px-2.5 pb-2">
              {list?.map((m) => (
                <VersionRow
                  key={m.id}
                  docId={doc.id}
                  path={path}
                  m={m}
                  isViewed={viewed === m.id}
                  isBaseline={(review?.origin.kind === "version" && review.origin.ref === String(m.id)) || (review?.origin.kind === "file" && m.name === FIRST_OPENED)}
                />
              ))}
            </div>
            <GitFile docId={doc.id} path={path} />
            <GitHistory docId={doc.id} path={path} />
          </div>
        </>
      )}
    </div>
  );
}
