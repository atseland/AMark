import { create } from "zustand";

interface ImagesState {
  /** Hosts whose images the user allowed for a document, this session only. */
  allowed: Record<string, string[]>;
  /** Bumped when images must be re-resolved (the Formatted view rebuilds its image views). */
  epoch: Record<string, number>;
  allowHost: (docId: string, host: string) => void;
  forget: (docId: string) => void;
}

export const useImages = create<ImagesState>((set) => ({
  allowed: {},
  epoch: {},
  allowHost: (docId, host) =>
    set((s) => ({
      allowed: { ...s.allowed, [docId]: [...new Set([...(s.allowed[docId] ?? []), host])] },
      epoch: { ...s.epoch, [docId]: (s.epoch[docId] ?? 0) + 1 },
    })),
  forget: (docId) =>
    set((s) => {
      const allowed = { ...s.allowed };
      const epoch = { ...s.epoch };
      delete allowed[docId];
      delete epoch[docId];
      return { allowed, epoch };
    }),
}));

export function isHostAllowed(docId: string, host: string): boolean {
  return (useImages.getState().allowed[docId] ?? []).includes(host);
}

interface DialogState {
  open: boolean;
  docId: string | null;
  show: (docId: string) => void;
  hide: () => void;
}

/** The "Insert image" dialog (Mod-Shift-I). */
export const useImageDialog = create<DialogState>((set) => ({
  open: false,
  docId: null,
  show: (docId) => set({ open: true, docId }),
  hide: () => set({ open: false }),
}));
