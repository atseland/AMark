import { useMemo } from "react";
import type { Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { errorMessage } from "../../lib/ipc";
import { stripMarkers } from "../comments/markers";
import { diffText } from "../review/diff";
import { RenderedVersion } from "./Rendered";
import { closeVersionView, restoreText, restoreVersion, toggleCompare, useVersions, versionLabel } from "./store";

function CompareView({ from, to }: { from: string; to: string }) {
  const parts = useMemo(() => {
    const a = stripMarkers(from);
    const b = stripMarkers(to);
    const out: Array<{ t: "eq" | "del" | "ins"; s: string }> = [];
    let pa = 0;
    for (const h of diffText(a, b)) {
      if (h.aFrom > pa) out.push({ t: "eq", s: a.slice(pa, h.aFrom) });
      if (h.aTo > h.aFrom) out.push({ t: "del", s: a.slice(h.aFrom, h.aTo) });
      if (h.bTo > h.bFrom) out.push({ t: "ins", s: b.slice(h.bFrom, h.bTo) });
      pa = h.aTo;
    }
    if (pa < a.length) out.push({ t: "eq", s: a.slice(pa) });
    return out;
  }, [from, to]);
  return (
    <>
      {parts.map((p, i) =>
        p.t === "eq" ? (
          <span key={i}>{p.s}</span>
        ) : p.t === "del" ? (
          <del key={i} className="am-del">
            {p.s}
          </del>
        ) : (
          <ins key={i} className="am-ins am-ins-new">
            {p.s}
          </ins>
        ),
      )}
    </>
  );
}

/** Read-only view of a saved version, shown in place of the editor. */
export function VersionPane({ doc }: { doc: Doc }) {
  const v = useVersions((s) => s.viewing[doc.id]);
  if (!v) return null;
  const { snapshot, compare, git } = v;
  const when = new Date(snapshot.inserted_at).toLocaleString();
  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-bg" data-testid="version-pane" data-version-id={snapshot.id}>
      <div className="flex shrink-0 items-center gap-2 border-b border-line bg-panel px-4 py-2 text-[12.5px]">
        <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-muted">Read-only</span>
        {git && <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-muted">git</span>}
        <span className="font-medium text-fg">{versionLabel(snapshot)}</span>
        <span className="text-faint">{when}</span>
        <div className="ml-auto flex items-center gap-1">
          <button
            className={`rounded px-2 py-0.5 hover:bg-hover ${compare ? "bg-hover text-fg" : "text-muted"}`}
            onClick={() => toggleCompare(doc.id)}
          >
            Compare with current
          </button>
          <button
            className="rounded bg-primary px-2 py-0.5 text-primary-fg disabled:opacity-40"
            disabled={git?.lossy === true}
            title={git?.lossy ? "This version is not valid UTF-8 text and cannot be restored" : undefined}
            onClick={() => (git ? restoreText(doc.id, snapshot.content) : restoreVersion(doc.id, snapshot.id)).then(
              () => useUi.getState().notify("Version restored (undo with ⌘Z)"),
              (e) => useUi.getState().notify(errorMessage(e), "error"),
            )}
          >
            Restore this version
          </button>
          <button className="rounded border border-control px-2 py-0.5 hover:bg-hover" onClick={() => closeVersionView(doc.id)}>
            Back to editing
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {/* Like the document's own view: rendered in Formatted, the Markdown (monospace) in Source. A comparison is always the Markdown. */}
        {!compare && doc.view === "formatted" ? (
          <div className="amark-column py-7 select-text">
            <RenderedVersion text={snapshot.content} />
          </div>
        ) : (
          <div className="amark-column py-6 font-mono text-[length:var(--text-source)] leading-[var(--lh-source)] break-words whitespace-pre-wrap select-text" data-testid="version-source">
            {compare ? <CompareView from={snapshot.content} to={doc.text} /> : stripMarkers(snapshot.content)}
          </div>
        )}
      </div>
      {compare && (
        <div className="shrink-0 border-t border-line px-4 py-1 text-[11.5px] text-muted">
          <del className="am-del">Struck through</del>: only in this version. <ins className="am-ins am-ins-new">Highlighted</ins>: only in the current text.
        </div>
      )}
    </div>
  );
}
