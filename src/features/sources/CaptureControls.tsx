import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { useDocuments } from "../../stores/documents";
import { useCapture } from "./captureStore";
import { citationNumbers, useCitations } from "./store";
import { openSourceViewer } from "./viewer";

/** "Capture as source" in the browser toolbar: keeps the tab's page. `word`: how much of the name fits. */
export function CaptureButton({ tab, url, disabled, word = "none" }: { tab: number; url: string; disabled: boolean; word?: "none" | "short" | "full" }) {
  const captured = useCapture((s) => s.captured[tab]?.url === url);
  const busy = useCapture((s) => !!s.busy[tab]);
  const title = busy ? "Capturing the page…" : captured ? "Captured. Capture the page again" : "Capture this page as a source";
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      data-testid="capture"
      data-captured={captured}
      disabled={disabled || busy}
      onClick={() => void useCapture.getState().capture(tab)}
      className={`am-btn no-drag ${word === "none" ? "am-btn-icon" : ""}`}
    >
      {busy ? <span className="h-3 w-3 animate-spin rounded-full border border-muted border-t-transparent" /> : (captured || word === "none") && <Icon name={captured ? "captured" : "capture"} size={14} />}
      {word !== "none" && <span>{captured ? "Captured" : word === "full" ? "Capture as source" : "Capture"}</span>}
    </button>
  );
}

/**
 * A row above the page (not a toast: HTML cannot be drawn over the native view). It says where the
 * capture went and stays until dismissed or until the tab goes elsewhere.
 */
export function CaptureNotice({ activeTab }: { activeTab: number }) {
  const notice = useCapture((s) => s.notice);
  const docId = useDocuments((s) => s.activeId);
  const cited = useCitations((s) => (docId ? s.byDoc[docId] : undefined));
  if (!notice || notice.tab !== activeTab) return null;
  // The number the active document cites this capture under, when it does.
  const found = cited?.find((c) => c.source_id === notice.sourceId);
  const n = found && cited ? citationNumbers(cited).get(found.label.toLowerCase()) : undefined;
  return (
    <div role="status" data-testid="capture-notice" className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-app px-2.5 py-1.5 text-[12px]">
      <Icon name="check" size={14} className="shrink-0" />
      <span className="shrink-0">
        Captured as source
        {n !== undefined && <span className="am-tag ml-1">[{n}]</span>}
      </span>
      <span className="min-w-0 flex-1 truncate text-faint" title={notice.title}>
        {notice.title}
      </span>
      <button
        type="button"
        data-testid="capture-view"
        aria-label="View the captured copy"
        className="no-drag min-h-6 shrink-0 rounded px-1 text-accent underline underline-offset-2 hover:bg-hover"
        onClick={() => {
          useCapture.getState().dismiss(notice.id);
          openSourceViewer({ sourceId: notice.sourceId });
        }}
      >
        View
      </button>
      <button type="button" data-testid="capture-saved" className="no-drag min-h-6 shrink-0 rounded px-1 text-accent underline underline-offset-2 hover:bg-hover" onClick={() => useCapture.getState().showInSources(notice.sourceId)}>
        In Sources
      </button>
      <IconButton icon="close" size={12} title="Dismiss" onClick={() => useCapture.getState().dismiss(notice.id)} />
    </div>
  );
}
