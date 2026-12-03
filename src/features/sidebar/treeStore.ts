/** What the file tree looks like, kept outside it: the folder header's actions change it too, and it survives switching sidebar tabs. */
import { create } from "zustand";

interface TreeUi {
  expanded: ReadonlySet<string>;
  /** The row that has the tree's one tab stop. */
  current: string | null;
  /** The row being renamed. */
  renaming: string | null;
  /** A new file being named in `dir`: nothing is on disk until the name is confirmed. `seq` renews the field. */
  creating: { dir: string; name: string; seq: number } | null;
  /** A row that should get the keyboard focus once it is drawn. */
  wanted: string | null;
  setExpanded: (path: string, open: boolean) => void;
  setCurrent: (path: string) => void;
  rename: (path: string | null) => void;
  create: (dir: string, name: string) => void;
  endCreate: () => void;
  want: (path: string | null) => void;
}

let sequence = 0;

export const useTreeUi = create<TreeUi>((set) => ({
  expanded: new Set(),
  current: null,
  renaming: null,
  creating: null,
  wanted: null,
  setExpanded: (path, open) =>
    set((s) => {
      if (s.expanded.has(path) === open) return s;
      const expanded = new Set(s.expanded);
      if (open) expanded.add(path);
      else expanded.delete(path);
      return { expanded };
    }),
  setCurrent: (current) => set({ current }),
  rename: (renaming) => set({ renaming, creating: null }),
  create: (dir, name) => set({ creating: { dir, name, seq: ++sequence }, renaming: null }),
  endCreate: () => set({ creating: null }),
  want: (wanted) => set(wanted === null ? { wanted } : { wanted, current: wanted }),
}));
