import { create } from "zustand";
import { activeDoc } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { getEditor } from "../editor/formatCommands";
import { DEFAULT_FLAGS, normaliseFlags, type FindFlags } from "./model";
import type { FindAdapter, FindStatus } from "./types";

interface FindState {
  open: boolean;
  replaceOpen: boolean;
  query: string;
  replacement: string;
  flags: FindFlags;
  status: FindStatus;
  /** Bumped to move focus into the query field (also when the panel is already open). */
  focusTick: number;
  message: string;
  show: (opts?: { replace?: boolean; seed?: boolean }) => void;
  hide: () => void;
  setQuery: (q: string) => void;
  setReplacement: (r: string) => void;
  setFlags: (f: Partial<FindFlags>) => void;
  setStatus: (s: FindStatus) => void;
  step: (dir: 1 | -1) => void;
  replaceOne: () => void;
  replaceEvery: () => void;
}

/** The find adapter of the editor the user is looking at. */
export function activeFindAdapter(): FindAdapter | undefined {
  const d = activeDoc();
  return d ? getEditor(d.id, d.view)?.find : undefined;
}

export const useFind = create<FindState>((set, get) => ({
  open: false,
  replaceOpen: false,
  query: "",
  replacement: "",
  flags: DEFAULT_FLAGS,
  status: { count: 0, current: -1 },
  focusTick: 0,
  message: "",
  show: (opts) => {
    const s = get();
    let query = s.query;
    if (opts?.seed !== false) {
      const d = activeDoc();
      const sel = d ? getEditor(d.id, d.view)?.getSelection().text : "";
      if (sel && !sel.includes("\n") && sel.length <= 120) query = sel;
    }
    const flags = s.open ? s.flags : normaliseFlags(useSettings.getState().prefs.text_search_flags);
    set({ open: true, query, flags, replaceOpen: opts?.replace ? true : s.replaceOpen, focusTick: s.focusTick + 1, message: "" });
  },
  hide: () => {
    set({ open: false, message: "" });
    const d = activeDoc();
    if (d) getEditor(d.id, d.view)?.focus();
  },
  setQuery: (query) => set({ query, message: "" }),
  setReplacement: (replacement) => set({ replacement }),
  setFlags: (f) => {
    const flags = { ...get().flags, ...f };
    set({ flags, message: "" });
    void useSettings.getState().update({ text_search_flags: flags });
  },
  setStatus: (status) => set({ status }),
  step: (dir) => {
    if (!get().open) {
      get().show();
      return;
    }
    const a = activeFindAdapter();
    if (a) set({ status: dir === 1 ? a.next() : a.prev(), message: "" });
  },
  replaceOne: () => {
    const a = activeFindAdapter();
    if (a) set({ status: a.replaceCurrent(get().replacement), message: "" });
  },
  replaceEvery: () => {
    const a = activeFindAdapter();
    if (!a) return;
    const n = a.replaceAll(get().replacement);
    set({ status: a.status(), message: n ? `Replaced ${n}` : "" });
  },
}));
