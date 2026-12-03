/**
 * The citations of the open documents (M5c), re-read a moment after each edit (longer for large
 * documents), and their statuses kept up to date. The editor marks, the Sources pane and the badge
 * read from here.
 */
import { create } from "zustand";
import { CHUNK_FROM } from "../../lib/mdChunks";
import { useDocuments } from "../../stores/documents";
import { scanCitations, type ScannedCitation } from "./citations";
import { onSourcesChanged, sourcesIpc } from "./ipc";
import { registerSourceViewer } from "./viewer";
import { ensureStatuses, invalidateSources, useSources } from "./status";

interface CitationsState {
  byDoc: Record<string, ScannedCitation[]>;
}

export const useCitations = create<CitationsState>(() => ({ byDoc: {} }));

const NONE: ScannedCitation[] = [];
export const citationsOf = (docId: string | null | undefined): ScannedCitation[] => (docId ? (useCitations.getState().byDoc[docId] ?? NONE) : NONE);

/** What the views show of a citation: same labels, sources, quotes and metadata means no redraw. */
const fingerprint = (list: ScannedCitation[]) => {
  const numbers = citationNumbers(list);
  return list.map((c) => [c.label, c.source_id, c.quote, c.title, c.url, c.accessed, c.refs.length, numbers.get(c.label.toLowerCase())].join("\u0001")).join("\u0002");
};

export const scanDelay = (length: number) => (length < CHUNK_FROM ? 200 : 700);

/** Reads one document's citations now and looks up what is unknown about them. */
export function refreshDocCitations(docId: string): Promise<void> {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d || d.status !== "ready") return Promise.resolve();
  const list = scanCitations(d.text);
  const old = useCitations.getState().byDoc[docId];
  // Positions move with every edit; only a change in what is shown replaces the entry.
  if (!old ? list.length > 0 : fingerprint(old) !== fingerprint(list)) {
    useCitations.setState((s) => ({ byDoc: { ...s.byDoc, [docId]: list } }));
  }
  return ensureStatuses(list);
}

function refreshAll(): Promise<unknown> {
  return Promise.all(useDocuments.getState().docs.map((d) => refreshDocCitations(d.id)));
}

/** Everything cited in the open documents, asked again (after sources were forgotten). */
function askAgain(): void {
  void ensureStatuses(Object.values(useCitations.getState().byDoc).flat());
}

export async function startSources(): Promise<() => void> {
  // Scripted verification hook (like window.__amark), shared with the viewer (`start.ts`).
  const w = window as unknown as { __amarkSources?: object };
  w.__amarkSources = { ...w.__amarkSources, useCitations, useSources, refreshDocCitations, invalidateSources, sourcesIpc, registerSourceViewer };
  const seen = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const check = () => {
    const alive = new Set<string>();
    for (const d of useDocuments.getState().docs) {
      if (d.status !== "ready") continue;
      alive.add(d.id);
      if (seen.get(d.id) === d.text) continue;
      const first = !seen.has(d.id);
      seen.set(d.id, d.text);
      clearTimeout(timers.get(d.id));
      timers.set(
        d.id,
        setTimeout(() => {
          timers.delete(d.id);
          void refreshDocCitations(d.id);
        }, first ? 0 : scanDelay(d.text.length)),
      );
    }
    for (const id of [...seen.keys()]) {
      if (alive.has(id)) continue;
      seen.delete(id);
      clearTimeout(timers.get(id));
      timers.delete(id);
      if (useCitations.getState().byDoc[id]) {
        useCitations.setState((s) => ({ byDoc: Object.fromEntries(Object.entries(s.byDoc).filter(([k]) => k !== id)) }));
      }
    }
  };
  const unDocs = useDocuments.subscribe(check);
  check();
  // Without the event (no backend, as in a browser preview) the marks still work, only less fresh.
  const unChanged = await onSourcesChanged((ids) => {
    invalidateSources(ids);
    // A newly captured source also answers for the ones unknown until now.
    invalidateSources(null);
    askAgain();
  }).catch(() => () => undefined);
  const onFocus = () => {
    invalidateSources(null);
    askAgain();
    void refreshAll();
  };
  window.addEventListener("focus", onFocus);
  return () => {
    unDocs();
    unChanged();
    window.removeEventListener("focus", onFocus);
    for (const t of timers.values()) clearTimeout(t);
  };
}

/** Display numbers by lower-cased label, in the order the references are read. Nothing is renumbered in the file. */
export function citationNumbers(list: ScannedCitation[]): Map<string, number> {
  const at = (c: ScannedCitation) => c.refs[0]?.from ?? Number.MAX_SAFE_INTEGER;
  return new Map([...list].sort((a, b) => at(a) - at(b) || a.def.from - b.def.from).map((c, i) => [c.label.toLowerCase(), i + 1]));
}
