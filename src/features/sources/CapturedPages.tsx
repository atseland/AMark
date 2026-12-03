/** The pages captured on this machine that the active document does not cite: view or delete them. */
import { useEffect, useRef, useState } from "react";
import { InlineConfirm } from "../../components/InlineConfirm";
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { useCapture } from "./captureStore";
import { sourcesIpc, type Source } from "./ipc";
import { invalidateSources, useSources } from "./status";
import { openSourceViewer } from "./viewer";

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

const link = "min-h-6 shrink-0 rounded text-accent underline underline-offset-2 hover:bg-hover";

function Page({ source, current, onDeleted }: { source: Source; current: boolean; onDeleted: () => void }) {
  const [asking, setAsking] = useState(false);
  const title = source.title.trim() || source.url;
  const remove = async () => {
    try {
      await sourcesIpc.remove(source.id);
      invalidateSources([source.id]);
      onDeleted();
    } catch (e) {
      useUi.getState().notify(`Could not delete the captured page: ${errorMessage(e)}`, "error");
    }
  };
  return (
    <li data-testid="captured-page" data-source={source.id} aria-current={current || undefined} tabIndex={-1} className={`am-card px-2.5 py-2 text-[12px] ${current ? "am-card-on" : ""}`}>
      <div className="flex items-center gap-2.5">
        <span className="min-w-0 flex-1 truncate font-semibold" title={title}>
          {title}
        </span>
        <button type="button" className={link} data-testid="captured-view" aria-label={`View ${title}`} onClick={() => openSourceViewer({ sourceId: source.id })}>
          View
        </button>
        <button type="button" className={link} data-testid="captured-delete" aria-label={`Delete ${title}`} aria-expanded={asking} onClick={() => setAsking(true)}>
          Delete
        </button>
      </div>
      <div className="truncate font-mono text-faint" title={source.final_url || source.url}>
        {source.site.replace(/^https?:\/\//, "")} · captured {when(source.captured_at)} by {source.captured_by === "agent" ? "the agent" : "you"}
      </div>
      {asking && (
        <InlineConfirm
          testId="captured-delete-confirm"
          question="Delete this captured copy? A citation of it, in this or another document, can then no longer be checked here."
          confirm="Delete"
          onConfirm={() => void remove()}
          onCancel={() => setAsking(false)}
        />
      )}
    </li>
  );
}

/** `cited`: the sources the active document cites. `onListed`: the list was drawn anew. */
export function CapturedPages({ cited, onListed }: { cited: ReadonlySet<string>; onListed?: () => void }) {
  const revealed = useCapture((s) => s.revealed);
  // Moves on when sources were captured, checked or deleted.
  const generation = useSources((s) => s.generation);
  const [list, setList] = useState<Source[]>([]);
  const [deletions, setDeletions] = useState(0);
  const listed = useRef(onListed);
  useEffect(() => {
    listed.current = onListed;
  });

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
  }, [generation, revealed?.seq, deletions]);
  useEffect(() => listed.current?.(), [list]);

  const shown = list.filter((s) => !cited.has(s.id));
  if (!shown.length) return null;
  return (
    <section aria-label="Captured pages, not cited" data-testid="captured-pages" className="px-2.5 py-2.5">
      <h2 className="pb-1.5 text-[12px] font-semibold text-faint">Captured pages, not cited ({shown.length})</h2>
      <ul className="flex flex-col gap-2">
        {shown.map((s) => (
          <Page key={s.id} source={s} current={revealed?.sourceId === s.id} onDeleted={() => setDeletions((n) => n + 1)} />
        ))}
      </ul>
    </section>
  );
}
