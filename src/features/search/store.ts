import { create } from "zustand";
import { errorMessage, searchEvents, searchIpc, type NameHit, type SearchFileResult, type SearchSummary } from "../../lib/ipc";
import { activeDoc, useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useLayout } from "../../stores/layout";
import { useSettings } from "../../stores/settings";
import { getEditor } from "../editor/formatCommands";
import { findAll, normaliseFlags, type FindFlags } from "../find/model";
import { activeFindAdapter, useFind } from "../find/store";

export const MIN_TEXT_QUERY = 2;

interface SearchState {
  query: string;
  flags: FindFlags;
  glob: string;
  names: NameHit[];
  files: SearchFileResult[];
  summary: SearchSummary | null;
  running: boolean;
  error: string | null;
  collapsed: Record<string, boolean>;
  focusTick: number;
  setQuery: (q: string) => void;
  setFlags: (f: Partial<FindFlags>) => void;
  setGlob: (g: string) => void;
  toggleCollapsed: (path: string) => void;
  focus: () => void;
  rerun: () => void;
}

let jobId = "";
let debounce: ReturnType<typeof setTimeout> | undefined;

function newId(): string {
  return crypto.randomUUID();
}

let listenReady: Promise<unknown> | null = null;

/** Register the event listeners once; a search must not start before both are in place. */
function startListening(): Promise<unknown> {
  if (listenReady) return listenReady;
  listenReady = Promise.all([
    searchEvents.onBatch((e) => {
      if (e.id !== jobId) return;
      useSearch.setState((s) => ({ files: [...s.files, ...e.files] }));
    }),
    searchEvents.onDone((e) => {
      if (e.id !== jobId) return;
      useSearch.setState({ running: false, summary: e.summary ?? null, error: e.error ?? null });
    }),
  ]);
  return listenReady;
}

function cancelCurrent() {
  if (jobId) void searchIpc.cancel(jobId).catch(() => undefined);
}

async function run() {
  const { query, flags, glob } = useSearch.getState();
  const root = useFolder.getState().folder;
  cancelCurrent();
  if (!root || query.trim() === "") {
    jobId = "";
    useSearch.setState({ names: [], files: [], summary: null, running: false, error: null });
    return;
  }
  // Names first (fast, always on), text search streams in behind it.
  searchIpc
    .names(root, query, 30)
    .then((names) => {
      if (useSearch.getState().query === query) useSearch.setState({ names });
    })
    .catch(() => undefined);
  if (query.length < MIN_TEXT_QUERY) {
    jobId = "";
    useSearch.setState({ files: [], summary: null, running: false, error: null });
    return;
  }
  await startListening();
  if (useSearch.getState().query !== query) return; // superseded while the listeners were being set up
  const id = newId();
  jobId = id;
  useSearch.setState({ files: [], summary: null, running: true, error: null });
  try {
    await searchIpc.textStart(id, root, query, flags, glob.trim() || undefined);
  } catch (e) {
    if (jobId === id) useSearch.setState({ running: false, error: errorMessage(e) });
  }
}

function schedule() {
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(() => void run(), 220);
}

export const useSearch = create<SearchState>((set, get) => ({
  query: "",
  flags: normaliseFlags(undefined),
  glob: "",
  names: [],
  files: [],
  summary: null,
  running: false,
  error: null,
  collapsed: {},
  focusTick: 0,
  setQuery: (query) => {
    set({ query });
    schedule();
  },
  setFlags: (f) => {
    const flags = { ...get().flags, ...f };
    set({ flags });
    void useSettings.getState().update({ text_search_flags: flags });
    schedule();
  },
  setGlob: (glob) => {
    set({ glob });
    schedule();
  },
  toggleCollapsed: (path) => set((s) => ({ collapsed: { ...s.collapsed, [path]: !s.collapsed[path] } })),
  focus: () => set((s) => ({ focusTick: s.focusTick + 1 })),
  rerun: () => void run(),
}));

/** Mod-Shift-F: show the sidebar's Search tab with the query field focused (seeded from the selection). */
export function focusFolderSearch(): void {
  const layout = useLayout.getState();
  layout.setVisible("sidebar", true);
  layout.setSidebarTab("search");
  const d = activeDoc();
  const sel = d ? getEditor(d.id, d.view)?.getSelection().text : "";
  const s = useSearch.getState();
  if (sel && !sel.includes("\n") && sel.length <= 120) s.setQuery(sel);
  s.focus();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Open a search hit: the file, with the find panel showing the same query and the match at `line`
 * selected and scrolled into view.
 */
export async function openSearchHit(path: string, line: number, query: string, flags: FindFlags): Promise<void> {
  const id = await useDocuments.getState().openFile(path);
  if (!id) return;
  for (let i = 0; i < 50; i++) {
    if (useDocuments.getState().docs.find((d) => d.id === id)?.status === "ready") break;
    await sleep(40);
  }
  const doc = useDocuments.getState().docs.find((d) => d.id === id);
  if (!doc) return;
  const all = findAll(doc.text, query, flags).matches;
  const idx = Math.max(0, all.findIndex((m) => m.line >= line));
  const lineText = doc.text.split("\n")[line - 1] ?? "";
  useFind.setState({ query, flags });
  useFind.getState().show({ seed: false });
  for (let i = 0; i < 40; i++) {
    const a = activeFindAdapter();
    if (a && a.status().count > 0) {
      useFind.setState({ status: a.goTo(idx, { expectedCount: all.length, lineText }) });
      return;
    }
    await sleep(80);
  }
  getEditor(id, doc.view)?.revealLine(line, lineText);
}
