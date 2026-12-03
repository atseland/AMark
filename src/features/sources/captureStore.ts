/** The toolbar's Capture button: which tabs show a page the user just captured. */
import { create } from "zustand";
import { errorMessage, type BrowserNavState } from "../../lib/ipc";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { useBrowser } from "../browser/store";
import { sourcesIpc } from "./ipc";

export interface Captured {
  /** The tab's address when it was captured. */
  url: string;
  sourceId: string;
}

export interface CaptureNotice {
  id: number;
  tab: number;
  sourceId: string;
  title: string;
}

interface CaptureState {
  /** Per tab, until the tab navigates. */
  captured: Record<number, Captured>;
  busy: Record<number, boolean>;
  notice: CaptureNotice | null;
  /** The capture the user asked to see in the Sources tab; `seq` tells a second ask apart. */
  revealed: { sourceId: string; seq: number } | null;
  showInSources: (sourceId: string) => void;
  capture: (tab: number) => Promise<void>;
  /** The tab starts to load something: what was captured is no longer what it shows. */
  navigated: (tab: number) => void;
  /** Watches the browser's state for navigations and closed tabs. */
  follow: (before: BrowserNavState, after: BrowserNavState) => void;
  dismiss: (id: number) => void;
}

/** Navigations per tab, so that a capture overtaken by one does not mark the new page. */
const navigations = new Map<number, number>();
let nextNotice = 1;

function without<T>(map: Record<number, T>, key: number): Record<number, T> {
  const next = { ...map };
  delete next[key];
  return next;
}

export const useCapture = create<CaptureState>((set, get) => ({
  captured: {},
  busy: {},
  notice: null,
  revealed: null,

  showInSources: (sourceId) => {
    const layout = useLayout.getState();
    layout.setDrawerTab("sources");
    layout.setVisible("drawer", true);
    set((s) => ({ revealed: { sourceId, seq: (s.revealed?.seq ?? 0) + 1 } }));
  },

  capture: async (tab) => {
    const url = useBrowser.getState().nav.tabs.find((t) => t.id === tab)?.url;
    if (url === undefined || get().busy[tab]) return;
    const epoch = navigations.get(tab) ?? 0;
    set((s) => ({ busy: { ...s.busy, [tab]: true }, notice: s.notice?.tab === tab ? null : s.notice }));
    try {
      const source = await sourcesIpc.capture(tab);
      const still = (navigations.get(tab) ?? 0) === epoch;
      const id = nextNotice++;
      set((s) => ({
        captured: still ? { ...s.captured, [tab]: { url, sourceId: source.id } } : s.captured,
        notice: { id, tab, sourceId: source.id, title: source.title.trim() || source.url },
      }));
    } catch (e) {
      useUi.getState().notify(`Capture failed: ${errorMessage(e)}`, "error");
    } finally {
      set((s) => ({ busy: without(s.busy, tab) }));
    }
  },

  navigated: (tab) => {
    navigations.set(tab, (navigations.get(tab) ?? 0) + 1);
    if (get().captured[tab]) set((s) => ({ captured: without(s.captured, tab) }));
    // The row is about the page the tab leaves.
    if (get().notice?.tab === tab) set({ notice: null });
  },

  follow: (before, after) => {
    for (const was of before.tabs) {
      const now = after.tabs.find((t) => t.id === was.id);
      if (!now || now.url !== was.url || (now.loading && !was.loading)) get().navigated(was.id);
    }
  },

  dismiss: (id) => set((s) => (s.notice?.id === id ? { notice: null } : s)),
}));
