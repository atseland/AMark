/**
 * The review of each tracked file as the window shows it: the numbered items (`ledger.ts`,
 * `items.ts`), which one is selected, and whether the review is open (`openRule.ts`). Computed from
 * the review service's change list, the proposals and the comments in the text; nothing here
 * changes a document.
 */
import { create } from "zustand";
import { useDocuments } from "../../stores/documents";
import { useComments } from "../comments/store";
import { useProposals } from "../proposals/store";
import type { Proposal } from "../proposals/ipc";
import { commentItemId, ledgerInputs, reviewItems, type ReviewItem } from "./items";
import { assign, decidable, emptyLedger, markDecided, serializeLedger, tally, type Entry, type Ledger, type Tally } from "./ledger";
import { reviewIsOpen, undecided } from "./openRule";
import { getReview, patchReview, useReview } from "./store";

export interface Session {
  ledger: Ledger;
  byId: Record<string, Entry>;
  items: ReviewItem[];
  /** The selected item when it is not a change (those are `focusedId` of the review). */
  picked: string | null;
  open: boolean;
}

export const NO_ITEMS: ReviewItem[] = [];

export const useSession = create<{ byDoc: Record<string, Session> }>(() => ({ byDoc: {} }));

export const getSession = (docId: string): Session | undefined => useSession.getState().byDoc[docId];

const fresh = (ledger: Ledger = emptyLedger()): Session => ({ ledger, byId: {}, items: NO_ITEMS, picked: null, open: false });

function put(docId: string, s: Session): void {
  useSession.setState((st) => ({ byDoc: { ...st.byDoc, [docId]: s } }));
}

/** Told when a file's numbering changed, so that it can be stored with the file's review. */
let persist: (docId: string) => void = () => undefined;
export function setLedgerPersist(fn: (docId: string) => void): void {
  persist = fn;
}

/** The numbering stored with a file, read when the file is tracked. */
export function loadLedger(docId: string, ledger: Ledger): void {
  put(docId, { ...fresh(ledger), picked: getSession(docId)?.picked ?? null });
}

/** A new baseline is a new review. */
export function resetLedger(docId: string): void {
  const cur = getSession(docId);
  if (!cur) return;
  put(docId, { ...cur, ledger: { ...emptyLedger(), comment: cur.ledger.comment, entries: cur.ledger.entries.filter((e) => e.kind === "comment") }, byId: {}, items: NO_ITEMS, picked: null });
  persist(docId);
}

export function dropSession(docId: string): void {
  useSession.setState((st) => {
    if (!(docId in st.byDoc)) return st;
    const { [docId]: _gone, ...rest } = st.byDoc;
    void _gone;
    return { byDoc: rest };
  });
}

export const openProposals = (path: string, all: readonly Proposal[]): Proposal[] => all.filter((p) => p.path === path && (p.status === "pending" || p.status === "conflict"));

/** Computes a file's items from what the stores hold now. */
export function syncSession(docId: string): void {
  const r = getReview(docId);
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  // Not before the file's changes have been computed once: an empty list then would read as
  // "everything is gone", close the stored review and start the numbering over.
  if (!r?.loaded || r.rev === 0 || !d) return;
  const cur = getSession(docId) ?? fresh();
  const sources = { text: d.text, changes: r.changes, proposals: openProposals(r.path, useProposals.getState().open), conflict: r.conflict, audit: r.audit };
  const assigned = assign(cur.ledger, ledgerInputs(sources).inputs, Date.now());
  const items = reviewItems(sources, assigned.byId);
  const counts = { changes: r.changes, proposals: sources.proposals.length, conflict: !!r.conflict };
  const open = reviewIsOpen({ ...counts, entered: cur.open || r.focusedId !== null || cur.picked !== null });
  const picked = cur.picked && items.some((i) => i.id === cur.picked) ? cur.picked : null;
  put(docId, { ledger: assigned.ledger, byId: assigned.byId, items, picked, open: open && undecided(counts) > 0 });
  if (serializeLedger(assigned.ledger) !== serializeLedger(cur.ledger)) persist(docId);
}

/** The user (or an agent tool) decided these items: said before the list is computed without them. */
export function noteDecided(docId: string, ids: readonly string[]): void {
  const cur = getSession(docId);
  if (!cur) return;
  const entries = ids.map((id) => cur.byId[id]).filter((e): e is Entry => !!e);
  if (!entries.length) return;
  put(docId, { ...cur, ledger: markDecided(cur.ledger, entries) });
  // Accepting may move nothing else: the decision itself has to be stored.
  persist(docId);
}

/** The tag of an item as it is numbered now. */
export function tagFor(docId: string, itemId: string): string | null {
  return getSession(docId)?.items.find((i) => i.id === itemId)?.tag ?? null;
}

/** The selected item: a picked proposal or conflict, the focused change, or the focused comment. */
export function selectedId(docId: string): string | null {
  const picked = getSession(docId)?.picked;
  if (picked) return picked;
  const change = getReview(docId)?.focusedId;
  if (change) return change;
  const comment = useComments.getState().focused[docId];
  return comment ? commentItemId(comment) : null;
}

export function useSelectedId(docId: string | undefined): string | null {
  const picked = useSession((s) => (docId ? (s.byDoc[docId]?.picked ?? null) : null));
  const change = useReview((s) => (docId ? (s.byDoc[docId]?.focusedId ?? null) : null));
  const comment = useComments((s) => (docId ? (s.focused[docId] ?? null) : null));
  return picked ?? change ?? (comment ? commentItemId(comment) : null);
}

/** Selects one item (or nothing): there is at most one selected item in a file. */
export function selectItem(docId: string, id: string | null): void {
  const s = getSession(docId);
  const item = id ? s?.items.find((i) => i.id === id) : undefined;
  const comments = useComments.getState();
  const kind = item?.kind ?? (id === null ? null : id.startsWith("c:") ? "comment" : id.startsWith("p:") || id === "conflict" ? "proposal" : "change");
  const comment = kind === "comment" ? (item?.kind === "comment" ? item.comment.id : id!.slice(2)) : null;
  if (s) put(docId, { ...s, picked: kind === "proposal" || kind === "conflict" ? id : null, open: s.open || (id !== null && kind !== "comment" && s.items.some((i) => decidable(i.kind))) });
  if ((comments.focused[docId] ?? null) !== comment) comments.setFocused(docId, comment);
  const focus = kind === "change" ? id : null;
  if (getReview(docId) && getReview(docId)!.focusedId !== focus) patchReview(docId, { focusedId: focus });
}

/** Leaves a review that holds only the user's own changes (the bar's ×). */
export function leaveReview(docId: string): void {
  selectItem(docId, null);
  const s = getSession(docId);
  if (s) put(docId, { ...s, open: false });
}

export const decidableItems = (items: readonly ReviewItem[]): ReviewItem[] => items.filter((i) => decidable(i.kind));

/** The next (or previous) undecided item from the selected one, round the file. */
export function stepTarget(items: readonly ReviewItem[], selected: string | null, dir: 1 | -1): ReviewItem | null {
  const list = decidableItems(items);
  if (!list.length) return null;
  const at = list.findIndex((i) => i.id === selected);
  if (at >= 0) return list[(at + dir + list.length) % list.length]!;
  // From a comment (or from nowhere): the nearest one in that direction.
  const from = items.find((i) => i.id === selected)?.from;
  if (from === undefined) return dir === 1 ? list[0]! : list[list.length - 1]!;
  return (dir === 1 ? list.find((i) => i.from >= from) : [...list].reverse().find((i) => i.from <= from)) ?? (dir === 1 ? list[0]! : list[list.length - 1]!);
}

/** "3 / 10": where the selected item stands among everything of the review, the decided included. */
export function positionOf(s: Session, id: string | null): { at: number; total: number } {
  const all = s.ledger.closed ? [] : s.ledger.entries.filter((e) => decidable(e.kind) && e.state !== "gone").sort((a, b) => a.pos - b.pos || a.n - b.n);
  const entry = id ? s.byId[id] : undefined;
  const at = entry && decidable(entry.kind) ? all.indexOf(entry) + 1 : 0;
  // Decided items whose entries a long review dropped still count (`Ledger.history`).
  return { at, total: all.length + (s.ledger.closed ? 0 : (s.ledger.history?.decided ?? 0)) };
}

export const tallyOf = (s: Session | undefined): Tally => tally(s?.ledger ?? emptyLedger());

export function useReviewOpen(docId: string | undefined): boolean {
  return useSession((s) => (docId ? (s.byDoc[docId]?.open ?? false) : false));
}

/** Follows the review, the proposals and the selection. */
export function startSession(): () => void {
  const loaded = () => Object.values(useReview.getState().byDoc).filter((r) => r.loaded);
  const offs = [
    useReview.subscribe((s, before) => {
      for (const [id, r] of Object.entries(s.byDoc)) {
        const was = before.byDoc[id];
        if (r === was || !r.loaded) continue;
        if (r.rev !== was?.rev || r.conflict !== was?.conflict || !was?.loaded) syncSession(id);
        if (r.focusedId && r.focusedId !== was?.focusedId) {
          // A change was gone to: that opens the review, and nothing else is selected.
          const cur = getSession(id);
          if (cur && (!cur.open || cur.picked)) put(id, { ...cur, picked: null, open: true });
          if (useComments.getState().focused[id]) useComments.getState().setFocused(id, null);
        }
      }
      for (const id of Object.keys(before.byDoc)) if (!s.byDoc[id]) dropSession(id);
    }),
    useProposals.subscribe((s, before) => {
      if (s.open !== before.open) for (const r of loaded()) syncSession(r.docId);
    }),
    useComments.subscribe((s, before) => {
      if (s.focused === before.focused) return;
      for (const [id, comment] of Object.entries(s.focused)) {
        if (!comment || comment === before.focused[id]) continue;
        const cur = getSession(id);
        if (cur?.picked) put(id, { ...cur, picked: null });
        if (getReview(id)?.focusedId) patchReview(id, { focusedId: null });
      }
    }),
  ];
  for (const r of loaded()) syncSession(r.docId);
  return () => offs.forEach((off) => off());
}
