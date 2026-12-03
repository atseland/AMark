/**
 * "Undo" for actions that act at once (accept, accept all, a new baseline, reject all, resolving a
 * thread, removing a citation): a stack of offers per document, newest last. The bar above the
 * editor shows the newest; Undo takes back the newest first, then the one before it, and so on. An
 * offer does not run out: it stays until it is used, dismissed, or the document is closed (N2-02;
 * Accept all has no other way back). At most `MAX_OFFERS` are kept per document.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { READING_VERSION, viewingVersion } from "../versions/store";

export interface UndoOffer {
  id: number;
  message: string;
  undo: () => void;
}

export const useUndo = create<{ byDoc: Record<string, UndoOffer[]> }>(() => ({ byDoc: {} }));

/**
 * How many review bars show the last action with its Undo right now. While none does (no review,
 * a narrow bar, only proposals, an old version, focus mode), the toast holds it instead.
 */
export const useUndoInBar = create<{ n: number }>(() => ({ n: 0 }));

export const MAX_OFFERS = 20;
/** Said in the bar, so that nobody has to guess how long Undo lasts. */
export const UNDO_LIFETIME = "Undo stays here until you dismiss it or close the document.";
let next = 1;

function setOffers(docId: string, offers: UndoOffer[]): void {
  useUndo.setState((s) => {
    const byDoc = { ...s.byDoc };
    if (offers.length) byDoc[docId] = offers;
    else delete byDoc[docId];
    return { byDoc };
  });
}

/** Drops one offer (`id`), or every offer of the document (no `id`: the document closed). */
export function dismissUndo(docId: string, id?: number): void {
  const cur = useUndo.getState().byDoc[docId];
  if (!cur) return;
  setOffers(docId, id === undefined ? [] : cur.filter((o) => o.id !== id));
}

export function offerUndo(docId: string, message: string, undo: () => void): void {
  const offers = [...(useUndo.getState().byDoc[docId] ?? []), { id: next++, message, undo }];
  setOffers(docId, offers.slice(-MAX_OFFERS));
}

/** The newest offer of a document. */
export function topUndo(docId: string): UndoOffer | undefined {
  return useUndo.getState().byDoc[docId]?.at(-1);
}

/** Takes back the newest action. If that fails the offer is gone (what it would restore no longer fits) and the error is said. */
export function runUndo(docId: string): void {
  const offer = topUndo(docId);
  if (!offer) return;
  // An Undo writes into the live text, which an old version hides while it is read: the offer stays for later.
  if (viewingVersion(docId)) return useUi.getState().notify(READING_VERSION, "error");
  dismissUndo(docId, offer.id);
  try {
    offer.undo();
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
}
