/** Where the caret is in the Source view, for the status bar. */
import { create } from "zustand";

export const useCursor = create<{ byDoc: Record<string, { line: number; column: number }>; set: (docId: string, line: number, column: number) => void }>((set) => ({
  byDoc: {},
  set: (docId, line, column) =>
    set((s) => {
      const at = s.byDoc[docId];
      return at && at.line === line && at.column === column ? s : { byDoc: { ...s.byDoc, [docId]: { line, column } } };
    }),
}));
