/**
 * What the browser refused or could not do in a tab. Nothing here expires or pushes the page down
 * by itself: a count in the toolbar (and a mark on the tab) opens the list.
 */
import { useEffect, useRef, useState, type Ref } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { browserIpc, errorMessage, type BrowserNotice } from "../../lib/ipc";
import { useUi } from "../../stores/ui";

const LIST_ID = "browser-notices";

const dismiss = (id: number) => void browserIpc.noticeDismiss(id).catch((e: unknown) => useUi.getState().notify(errorMessage(e), "error"));

const countWords = (n: number) => `${n} notice${n === 1 ? "" : "s"} for this tab`;

/** `labelled`: with the word, where the toolbar has room for it. */
export function NoticeButton({ count, open, onToggle, labelled = false, ref }: { count: number; open: boolean; onToggle: () => void; labelled?: boolean; ref?: Ref<HTMLButtonElement> }) {
  if (!count) return null;
  const title = `${countWords(count)}. ${open ? "Hide" : "Show"} them`;
  return (
    <button
      ref={ref}
      type="button"
      data-testid="notice-button"
      aria-label={title}
      title={title}
      aria-expanded={open}
      aria-controls={open ? LIST_ID : undefined}
      onClick={onToggle}
      className={`no-drag inline-flex h-7 shrink-0 items-center gap-1 rounded-full border-2 border-danger px-2 text-[12px] font-semibold text-danger tabular-nums hover:bg-hover ${open ? "bg-selected" : ""}`}
    >
      <Icon name="alert" size={14} />
      {count}
      {labelled && <span>{count === 1 ? "notice" : "notices"}</span>}
    </button>
  );
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A row under the toolbar (HTML cannot be drawn over the native view), shown when asked for. */
export function NoticeList({ notices, onClose }: { notices: BrowserNotice[]; onClose: () => void }) {
  const latestFirst = [...notices].reverse();
  const box = useRef<HTMLDivElement>(null);
  // Opened from its button: the keyboard goes into the list.
  useEffect(() => box.current?.focus(), []);
  return (
    <div
      ref={box}
      id={LIST_ID}
      role="region"
      aria-label="Notices for this tab"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      className="flex max-h-44 shrink-0 flex-col border-b border-line bg-app text-[12px]"
    >
      <div className="flex shrink-0 items-center gap-2 px-2.5 pt-1.5">
        <Icon name="alert" size={14} className="shrink-0 text-danger" />
        <span className="min-w-0 flex-1 font-semibold">Refused in this tab</span>
        {notices.length > 1 && (
          <button type="button" className="am-btn no-drag" onClick={() => notices.forEach((n) => dismiss(n.id))}>
            Dismiss all
          </button>
        )}
        <IconButton icon="close" size={12} title="Hide the notices" onClick={onClose} />
      </div>
      <ul className="min-h-0 overflow-y-auto pb-1">
        {latestFirst.map((n) => (
          <li key={n.id} className="flex items-start gap-2 py-0.5 pr-2.5 pl-8">
            <span className="shrink-0 pt-1 text-faint tabular-nums">{time(n.at)}</span>
            <span className="min-w-0 flex-1 pt-1 break-words text-fg select-text">{n.message}</span>
            <IconButton icon="close" size={12} title="Dismiss" onClick={() => dismiss(n.id)} />
          </li>
        ))}
      </ul>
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
