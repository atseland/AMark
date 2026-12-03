/** State of the source viewer, which takes the place of the page in the browser panel. */
import { create } from "zustand";
import { browserIpc, errorMessage } from "../../lib/ipc";
import { useBrowser } from "../browser/store";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { findMatches, validRange, type Range } from "./highlight";
import { sourcesIpc, type QuoteStatus, type RecheckResult, type Source } from "./ipc";
import { expandToWords, liveUrl } from "./textFragment";
import type { ViewerRequest } from "./viewer";

/** `unknown`: no source with this id on this machine. */
export type ViewerStatus = "loading" | "ready" | "unknown" | "error";

export interface QuoteState {
  status: QuoteStatus | "error";
  /** Where the quote is in the captured text. */
  range: Range | null;
}

export interface RecheckState {
  running: boolean;
  result: RecheckResult | null;
  /** Whether the viewer's quote is in the text the re-check captured. */
  quoteOnNew: QuoteStatus | null;
  error: string | null;
}

export interface ViewerFind {
  open: boolean;
  query: string;
  matches: Range[];
  current: number;
  /** Bumped to move keyboard focus into the find field. */
  focusToken: number;
}

interface ViewerState {
  /** What is shown; null while the viewer is closed. */
  request: ViewerRequest | null;
  /** The captured copy stands in the page's place; "live": the page itself is on screen, in `liveTab`. */
  mode: "copy" | "live";
  /** The browser tab the viewer opened the live page in. */
  liveTab: number | null;
  /** That tab is on its way: the switch of tabs is the viewer's own. */
  opening: boolean;
  /** Bumped by every `show`, also of the source already shown (focus and scroll again). */
  openToken: number;
  status: ViewerStatus;
  source: Source | null;
  text: string;
  quote: QuoteState | null;
  error: string | null;
  recheck: RecheckState;
  find: ViewerFind;
  show: (req: ViewerRequest) => void;
  /** `restoreFocus`: the user closed the viewer, so the keyboard goes back where it was. */
  close: (opts?: { restoreFocus?: boolean }) => void;
  runRecheck: () => Promise<void>;
  /** "Live page": loads it in a tab of its own (once), and shows that tab. */
  openLive: () => Promise<void>;
  /** Back to "Captured copy". */
  showCopy: () => void;
  /** The source was changed or deleted. */
  refresh: () => Promise<void>;
  showFind: () => void;
  closeFind: () => void;
  setQuery: (query: string) => void;
  step: (backwards: boolean) => void;
}

const NO_RECHECK: RecheckState = { running: false, result: null, quoteOnNew: null, error: null };
const NO_FIND: ViewerFind = { open: false, query: "", matches: [], current: 0, focusToken: 0 };

/** Counts what the viewer shows: an answer for something it no longer shows is dropped. */
let shown = 0;
let returnFocus: HTMLElement | null = null;

/** The address "Open live page" loads; null when there is none the browser panel can open. */
export function livePageUrl(s: Pick<ViewerState, "request" | "source" | "text" | "quote">): string | null {
  if (!s.source) return null;
  const range = s.quote?.range;
  // The page's own words match better than the citation's (which may differ in quotes, dashes, case).
  const quote = range ? s.text.slice(...expandToWords(s.text, range.start, range.end)) : (s.request?.quote ?? null);
  return liveUrl(s.source.final_url || s.source.url, quote);
}

const IN_COPY = { mode: "copy", liveTab: null, opening: false } as const;

export const useSourceViewer = create<ViewerState>((set, get) => ({
  request: null,
  ...IN_COPY,
  openToken: 0,
  status: "loading",
  source: null,
  text: "",
  quote: null,
  error: null,
  recheck: NO_RECHECK,
  find: NO_FIND,

  show: (req) => {
    const mine = ++shown;
    if (!get().request) {
      const active = document.activeElement;
      returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
    }
    set((s) => ({
      request: req,
      ...IN_COPY,
      openToken: s.openToken + 1,
      status: "loading",
      source: null,
      text: "",
      quote: null,
      error: null,
      recheck: NO_RECHECK,
      find: NO_FIND,
    }));
    useLayout.getState().setVisible("browser", true);
    // The page view is about to be hidden and must not keep the keyboard.
    void browserIpc.focusMain().catch(() => undefined);
    void (async () => {
      try {
        const source = await sourcesIpc.get(req.sourceId);
        if (mine !== shown) return;
        if (!source) return set({ status: "unknown" });
        const wanted = req.quote?.trim() ? req.quote : null;
        const [text, quote] = await Promise.all([
          sourcesIpc.text(req.sourceId),
          wanted
            ? sourcesIpc.checkQuote(req.sourceId, wanted).catch(() => null)
            : Promise.resolve(undefined),
        ]);
        if (mine !== shown) return;
        let state: QuoteState | null = null;
        if (quote === null) state = { status: "error", range: null };
        else if (quote) state = { status: quote.status, range: quote.status === "found" ? validRange(text, quote.start, quote.end) : null };
        set({ status: "ready", source, text, quote: state });
      } catch (e) {
        if (mine === shown) set({ status: "error", error: errorMessage(e) });
      }
    })();
  },

  close: (opts) => {
    if (!get().request) return;
    shown++;
    set({ request: null, ...IN_COPY, source: null, text: "", quote: null, error: null, recheck: NO_RECHECK, find: NO_FIND });
    const back = returnFocus;
    returnFocus = null;
    if (opts?.restoreFocus && back?.isConnected) back.focus();
  },

  runRecheck: async () => {
    const { request, source, recheck } = get();
    if (!request || !source || recheck.running) return;
    const mine = shown;
    set({ recheck: { ...NO_RECHECK, running: true } });
    try {
      const quote = request.quote?.trim() ? request.quote : null;
      const results = await sourcesIpc.recheck([source.id], quote ? { [source.id]: [quote] } : undefined);
      const result = results.find((r) => r.source_id === source.id) ?? null;
      let quoteOnNew: QuoteStatus | null = null;
      if (result?.new_source_id && result.new_source_id !== source.id && quote) {
        quoteOnNew = (await sourcesIpc.checkQuote(result.new_source_id, quote).catch(() => null))?.status ?? null;
      }
      if (mine !== shown) return;
      set({ recheck: { running: false, result, quoteOnNew, error: result ? null : "The re-check gave no result." } });
    } catch (e) {
      if (mine === shown) set({ recheck: { ...NO_RECHECK, error: errorMessage(e) } });
    }
  },

  openLive: async () => {
    const url = livePageUrl(get());
    if (!url || get().opening || get().mode === "live") return;
    const mine = shown;
    const had = get().liveTab;
    try {
      if (had !== null && useBrowser.getState().nav.tabs.some((t) => t.id === had)) {
        set({ mode: "live", find: NO_FIND });
        await browserIpc.tabActivate(had);
        return;
      }
      set({ opening: true });
      // Tab switches are not acted on while opening (the new tab coming forward is one): they are
      // noted, and the bar is reconciled with them once the tab is there (round 2, 7).
      const before = useBrowser.getState().nav.activeTab;
      const seen = new Set<number | null>();
      const stop = useBrowser.subscribe((st) => seen.add(st.nav.activeTab));
      let tab: number | null = null;
      try {
        // The address goes to the tab made for it, by its id: which tab is active may have changed
        // since (an agent can switch tabs), and the page must not load over another one.
        tab = await browserIpc.tabNew();
        if (mine !== shown) return;
        set({ liveTab: tab, mode: "live", find: NO_FIND });
        await browserIpc.navigate(url, tab);
      } finally {
        stop();
      }
      if (mine !== shown || get().liveTab !== tab) return;
      // Another tab is in front: one that was switched to, or the new one came forward and was left.
      // The bar belongs to the new tab, so it goes. (The active tab still being the one from before,
      // without the new one ever seen, is the panel not having reported the new tab yet: the bar
      // stays, and the next switch decides as usual.)
      // Any switch counts, also one that came back to the tab from before (final re-check, 7).
      const now = useBrowser.getState().nav.activeTab;
      const switched = now !== before || [...seen].some((t) => t !== before);
      if (now !== tab && switched) {
        set({ opening: false });
        get().close();
      }
    } catch (e) {
      if (mine === shown) set({ mode: "copy" });
      useUi.getState().notify(errorMessage(e), "error");
    } finally {
      if (mine === shown) set({ opening: false });
    }
  },

  showCopy: () => {
    if (!get().request || get().mode === "copy") return;
    set({ mode: "copy" });
    // The page view is about to be hidden and must not keep the keyboard.
    void browserIpc.focusMain().catch(() => undefined);
  },

  refresh: async () => {
    const { request, status } = get();
    if (!request || status === "loading") return;
    const mine = shown;
    const source = await sourcesIpc.get(request.sourceId).catch(() => undefined);
    if (mine !== shown || source === undefined) return;
    if (!source) set({ status: "unknown", source: null, text: "", quote: null, find: NO_FIND });
    else if (status === "ready") set({ source });
    else get().show(request);
  },

  showFind: () => set((s) => ({ find: { ...s.find, open: true, matches: findMatches(s.text, s.find.query), focusToken: s.find.focusToken + 1 } })),
  closeFind: () => set((s) => ({ find: { ...s.find, open: false, matches: [], current: 0 } })),
  setQuery: (query) => set((s) => ({ find: { ...s.find, query, matches: findMatches(s.text, query), current: 0 } })),
  step: (backwards) =>
    set((s) => {
      const n = s.find.matches.length;
      return n ? { find: { ...s.find, current: (s.find.current + (backwards ? n - 1 : 1)) % n } } : s;
    }),
}));
