/** What the margin shows (Review options > In the margin), and what makes it show something again. */
import { create } from "zustand";
import { useDocuments } from "../../stores/documents";
import { useComments } from "../comments/store";
import { useReview } from "../review/store";

interface MarginState {
  /** Cards of changes and proposals. (Comment cards are `useComments.showCards`.) */
  changes: boolean;
  /** What this review has already decided, as quiet cards. */
  resolved: boolean;
  setChanges: (on: boolean) => void;
  setResolved: (on: boolean) => void;
}

export const useMargin = create<MarginState>((set) => ({
  changes: true,
  resolved: false,
  setChanges: (changes) => set({ changes }),
  setResolved: (resolved) => set({ resolved }),
}));

/** Going to a change that is hidden shows the changes again; a comment being opened or written shows the comments. */
export function startMarginFollow(): () => void {
  const active = () => useDocuments.getState().activeId;
  const offs = [
    useComments.subscribe((s, before) => {
      const id = active();
      if (!id) return;
      const opened = (s.focused[id] && s.focused[id] !== before.focused[id]) || (s.composer?.docId === id && before.composer?.docId !== id);
      if (opened && !s.showCards) s.toggleCards();
    }),
    useReview.subscribe((s, before) => {
      const id = active();
      if (!id) return;
      const now = s.byDoc[id]?.focusedId;
      if (now && now !== before.byDoc[id]?.focusedId && !useMargin.getState().changes) useMargin.getState().setChanges(true);
    }),
  ];
  return () => offs.forEach((off) => off());
}
