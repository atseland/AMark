/**
 * What the browser refused or could not do in a tab. Nothing here expires or pushes the page down
 * by itself: a count in the toolbar (and a mark on the tab) opens the list.
 */
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { browserIpc, errorMessage, type BrowserNotice } from "../../lib/ipc";
import { useUi } from "../../stores/ui";

const LIST_ID = "browser-notices";

const dismiss = (id: number) => void browserIpc.noticeDismiss(id).catch((e: unknown) => useUi.getState().notify(errorMessage(e), "error"));

const countWords = (n: number) => `${n} notice${n === 1 ? "" : "s"} for this tab`;

export function NoticeButton({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  if (!count) return null;
  const title = `${countWords(count)}. ${open ? "Hide" : "Show"} them`;
  return (
    <button
      type="button"
      data-testid="notice-button"
      aria-label={title}
      title={title}
      aria-expanded={open}
      aria-controls={open ? LIST_ID : undefined}
      onClick={onToggle}
      className={`no-drag inline-flex h-7 shrink-0 items-center gap-0.5 rounded px-1.5 text-[11.5px] font-semibold text-warning tabular-nums hover:bg-hover ${open ? "bg-selected" : ""}`}
    >
      <Icon name="alert" size={15} />
      {count}
    </button>
  );
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A row under the toolbar (HTML cannot be drawn over the native view), shown when asked for. */
export function NoticeList({ notices, onClose }: { notices: BrowserNotice[]; onClose: () => void }) {
  const latestFirst = [...notices].reverse();
  return (
    <div
      id={LIST_ID}
      role="region"
      aria-label="Notices for this tab"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
      className="flex max-h-44 shrink-0 flex-col border-b border-line bg-panel text-[12px]"
    >
      <ul className="min-h-0 overflow-y-auto">
        {latestFirst.map((n) => (
          <li key={n.id} className="flex items-start gap-2 px-3 py-1">
            <span className="shrink-0 pt-0.5 text-[11px] text-faint tabular-nums">{time(n.at)}</span>
            <span className="min-w-0 flex-1 pt-px break-words text-fg select-text">{n.message}</span>
            <IconButton icon="close" size={12} title="Dismiss" onClick={() => dismiss(n.id)} />
          </li>
        ))}
      </ul>
      {notices.length > 1 && (
        <div className="flex shrink-0 justify-end border-t border-line px-3 py-1">
          <button type="button" className="no-drag rounded border border-control px-2 py-0.5 text-fg hover:bg-hover" onClick={() => notices.forEach((n) => dismiss(n.id))}>
            Dismiss all
          </button>
        </div>
      )}
    </div>
  );
}

/** Says new notices aloud, also those of tabs that are not showing. */
export function NoticeAnnouncer({ notices }: { notices: BrowserNotice[] }) {
  const newest = notices.reduce((max, n) => Math.max(max, n.id), 0);
  const heard = useRef(newest);
  const [words, setWords] = useState("");
  useEffect(() => {
    const fresh = notices.filter((n) => n.id > heard.current);
    if (!fresh.length) return;
    heard.current = newest;
    setWords(fresh.map((n) => `Tab ${n.tab}: ${n.message}`).join(" "));
  }, [notices, newest]);
  return (
    <div role="status" className="sr-only">
      {words}
    </div>
  );
}
