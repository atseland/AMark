import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { useCapture } from "./captureStore";
import { openSourceViewer } from "./viewer";

/** "Capture" in the browser toolbar: keeps the tab's page as a source. `labelled`: with the word. */
export function CaptureButton({ tab, url, disabled, labelled = false }: { tab: number; url: string; disabled: boolean; labelled?: boolean }) {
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
      className={`no-drag inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded text-[12px] transition-colors disabled:text-disabled disabled:hover:bg-transparent ${
        labelled ? "px-1.5" : "w-7"
      } ${captured ? "bg-selected text-accent" : "text-muted hover:bg-hover hover:text-fg"}`}
    >
      {busy ? <span className="h-3 w-3 animate-spin rounded-full border border-muted border-t-transparent" /> : <Icon name={captured ? "captured" : "capture"} size={16} />}
      {labelled && <span>{captured ? "Captured" : "Capture"}</span>}
    </button>
  );
}

const button = "no-drag shrink-0 rounded border border-control px-2 py-0.5 text-[12px] text-fg hover:bg-hover";

/**
 * A row above the page (not a toast: HTML cannot be drawn over the native view). It says where the
 * capture went and stays until dismissed or until the tab goes elsewhere.
 */
export function CaptureNotice({ activeTab }: { activeTab: number }) {
  const notice = useCapture((s) => s.notice);
  if (!notice || notice.tab !== activeTab) return null;
  return (
    <div role="status" data-testid="capture-notice" className="shrink-0 border-b border-line bg-panel px-3 py-1 text-[12px]">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-muted" title={notice.title}>
          Captured <span className="text-fg">{notice.title}</span>
        </span>
        <IconButton icon="close" size={12} title="Dismiss" onClick={() => useCapture.getState().dismiss(notice.id)} />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-0.5">
        <button type="button" data-testid="capture-saved" className="no-drag rounded text-accent underline underline-offset-2 hover:bg-hover" onClick={() => useCapture.getState().showInSources(notice.sourceId)}>
          Saved to Sources
        </button>
        <button
          type="button"
          className={button}
          onClick={() => {
            useCapture.getState().dismiss(notice.id);
            openSourceViewer({ sourceId: notice.sourceId });
          }}
        >
          Open captured copy
        </button>
      </div>
    </div>
  );
}
