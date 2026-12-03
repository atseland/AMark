/** The pages captured on this machine, cited or not: where the browser's Capture button puts them. */
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { useCapture } from "./captureStore";
import { sourcesIpc, type Source } from "./ipc";
import { useSources } from "./status";
import { openSourceViewer } from "./viewer";

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

export function CapturedPages() {
  const revealed = useCapture((s) => s.revealed);
  // Moves on when sources were captured, checked or deleted.
  const generation = useSources((s) => s.generation);
  const [list, setList] = useState<Source[]>([]);
  const [open, setOpen] = useState(false);
  const rows = useRef<HTMLUListElement>(null);
  // The reveal this list has already moved to.
  const done = useRef(0);

  useEffect(() => {
    let gone = false;
    void sourcesIpc
      .list()
      .then((all) => {
        if (!gone) setList([...all].sort((a, b) => b.captured_at.localeCompare(a.captured_at)));
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [generation, revealed?.seq]);

  useEffect(() => {
    if (revealed) setOpen(true);
  }, [revealed]);

  useEffect(() => {
    if (!revealed || !open || done.current === revealed.seq) return;
    const row = rows.current?.querySelector<HTMLElement>(`[data-source="${revealed.sourceId}"]`);
    if (!row) return;
    done.current = revealed.seq;
    row.scrollIntoView?.({ block: "nearest" });
    row.focus();
  }, [revealed, open, list]);

  if (!list.length) return null;
  return (
    <section aria-label="Captured pages" data-testid="captured-pages" className="flex max-h-[60%] shrink-0 flex-col border-t border-line">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex shrink-0 items-center gap-1 px-3 py-1.5 text-left text-[12px] font-medium text-muted hover:bg-hover hover:text-fg">
        <Icon name="chevron" size={12} className={open ? "rotate-90" : ""} />
        Captured pages ({list.length})
      </button>
      {open && (
        <ul ref={rows} className="min-h-0 overflow-auto pb-1">
          {list.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                data-source={s.id}
                aria-current={revealed?.sourceId === s.id || undefined}
                title={`${s.final_url || s.url}\nOpen the captured copy`}
                onClick={() => openSourceViewer({ sourceId: s.id })}
                className={`block w-full px-3 py-1 text-left hover:bg-hover ${revealed?.sourceId === s.id ? "bg-selected" : ""}`}
              >
                <span className="block truncate text-[12.5px] text-fg">{s.title.trim() || s.url}</span>
                <span className="block truncate text-[11px] text-muted">
                  {s.site.replace(/^https?:\/\//, "")} · {when(s.captured_at)} by {s.captured_by === "agent" ? "the agent" : "you"}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
