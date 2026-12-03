/** The element each open document's editors are drawn in: what the margin measures its cards against. */
import { create } from "zustand";

interface Hosts {
  byDoc: Record<string, HTMLElement>;
  set: (docId: string, el: HTMLElement | null) => void;
}

export const useDocHosts = create<Hosts>((set) => ({
  byDoc: {},
  set: (docId, el) =>
    set((s) => {
      if (s.byDoc[docId] === (el ?? undefined)) return s;
      const byDoc = { ...s.byDoc };
      if (el) byDoc[docId] = el;
      else delete byDoc[docId];
      return { byDoc };
    }),
}));
