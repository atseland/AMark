import { openSourceViewer } from "./viewer";
import { useSources, type CitedQuote, type StatusView } from "./status";
import { StatusMark } from "./StatusMark";

function Item({ c, view }: { c: CitedQuote; view: StatusView }) {
  const source = useSources((s) => s.sources[c.source_id]);
  return (
    <div className="mt-1 border-l-2 border-line pl-2" data-testid="proposal-citation" data-status={view.status}>
      <div className="flex items-center gap-2">
        <button className="min-w-0 flex-1 truncate text-left text-[11.5px] text-accent hover:underline" title={source?.final_url ?? c.source_id} onClick={() => openSourceViewer({ sourceId: c.source_id, quote: c.quote })}>
          {source?.title || source?.final_url || c.source_id}
        </button>
        <StatusMark view={view} />
      </div>
      <div className="line-clamp-3 text-[11.5px] leading-snug break-words text-muted" title={c.quote}>
        “{c.quote}”
      </div>
    </div>
  );
}

export function CitationList({ list, views }: { list: CitedQuote[]; views: StatusView[] }) {
  if (!list.length) return null;
  return (
    <div className="mt-1 text-[11.5px] text-muted" data-testid="proposal-citations">
      Citations:
      {list.map((c, i) => (
        <Item key={`${c.source_id}\u0000${c.quote}`} c={c} view={views[i]!} />
      ))}
    </div>
  );
}
