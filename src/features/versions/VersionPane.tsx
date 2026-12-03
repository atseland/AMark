/**
 * An old version in the document's place (board A10): read only, the differences from the current
 * text marked (struck through: only in the old version; underlined: only now). The view takes the
 * keyboard, and Esc leaves it.
 */
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { dialogOpen } from "../../components/Dialog";
import { useDocuments, type Doc } from "../../stores/documents";
import { stripMarkers } from "../comments/markers";
import { getEditor } from "../editor/formatCommands";
import { diffText } from "../review/diff";
import { markedMarkdown } from "./marked";
import { RenderedVersion } from "./Rendered";
import { closeVersionView, useVersions, versionLabel } from "./store";

/** The Source view's reading: the Markdown with what differs marked. */
function SourceDiff({ from, to }: { from: string; to: string }) {
  const parts = useMemo(() => {
    const a = stripMarkers(from);
    const b = stripMarkers(to);
    const out: ReactNode[] = [];
    let pa = 0;
    diffText(a, b).forEach((h, i) => {
      if (h.aFrom > pa) out.push(a.slice(pa, h.aFrom));
      if (h.aTo > h.aFrom)
        out.push(
          <del key={`d${i}`} className="am-del">
            {a.slice(h.aFrom, h.aTo)}
          </del>,
        );
      if (h.bTo > h.bFrom)
        out.push(
          <ins key={`i${i}`} className="am-ins am-ins-new">
            {b.slice(h.bFrom, h.bTo)}
          </ins>,
        );
      pa = h.aTo;
    });
    if (pa < a.length) out.push(a.slice(pa));
    return out;
  }, [from, to]);
  return <>{parts}</>;
}

/** Leaves the version, and gives the keyboard back to the document. */
export function leaveVersion(doc: Pick<Doc, "id" | "view">): void {
  closeVersionView(doc.id);
  // Only the document on screen takes the keyboard back; a background tab's editor never does.
  requestAnimationFrame(() => {
    if (useDocuments.getState().activeId === doc.id) getEditor(doc.id, doc.view)?.focus();
  });
}

/** Where Escape belongs to the view: not in a field, the chat, a menu, a dialog or a request card. */
function escapeLeaves(e: KeyboardEvent): boolean {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || dialogOpen()) return false;
  const at = e.target instanceof Element ? e.target : null;
  // A request card's Escape is "Deny": the view must not take it first.
  return !at?.closest('input, textarea, select, [role="menu"], [role="dialog"], [role="alertdialog"], [data-testid="chat-panel"], [data-testid="agent-line"]');
}

function View({ doc, active }: { doc: Doc; active: boolean }) {
  const v = useVersions((s) => s.viewing[doc.id])!;
  const { snapshot } = v;
  const box = useRef<HTMLDivElement>(null);
  const marked = useMemo(() => markedMarkdown(snapshot.content, doc.text), [snapshot.content, doc.text]);
  useEffect(() => {
    // Every open document keeps its view mounted: only the one on screen takes the keyboard and Escape.
    if (!active) return;
    // After the click or key that opened it has been dealt with.
    const timer = setTimeout(() => box.current?.focus({ preventScroll: true }), 0);
    const key = (e: KeyboardEvent) => {
      if (!escapeLeaves(e)) return;
      e.preventDefault();
      e.stopPropagation();
      leaveVersion(doc);
    };
    window.addEventListener("keydown", key, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", key, true);
    };
  }, [active, doc.id, doc.view, snapshot.id, snapshot.inserted_at]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-bg" data-testid="version-pane" data-version-id={snapshot.id}>
      <div
        ref={box}
        tabIndex={-1}
        role="document"
        aria-label={`${versionLabel(snapshot)}, an old version, read only. Differences from the current text are marked. Escape goes back to the document.`}
        className="min-h-0 flex-1 overflow-auto outline-none"
        data-testid="version-view"
      >
        {doc.view === "formatted" ? (
          <div className="amark-column py-7 select-text">
            <RenderedVersion text={marked.text} />
          </div>
        ) : (
          <div className="amark-column py-6 font-mono text-[length:var(--text-source)] leading-[var(--lh-source)] break-words whitespace-pre-wrap select-text" data-testid="version-source">
            <SourceDiff from={snapshot.content} to={doc.text} />
          </div>
        )}
      </div>
    </div>
  );
}

/** `active`: the document is the one on screen (defaults to true for a pane shown on its own). */
export function VersionPane({ doc, active = true }: { doc: Doc; active?: boolean }) {
  const viewing = useVersions((s) => !!s.viewing[doc.id]);
  return viewing ? <View doc={doc} active={active} /> : null;
}
