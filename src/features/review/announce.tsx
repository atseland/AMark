/**
 * What a screen reader is told as the review moves (M9, the accessibility list): the position when an
 * item is selected ("Change 3 of 10, Agent, replaced rule"), and conflicts, new proposals and files
 * that are not approved when they appear. One polite live region that is always in the page.
 */
import { create } from "zustand";
import { useEffect } from "react";
import { basename } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useProposals } from "../proposals/store";
import { blockIndex, blocksOf } from "./blocks";
import type { ReviewItem } from "./items";
import { decidable } from "./ledger";
import { positionOf, selectedId, useSession, type Session } from "./session";
import { useReview } from "./store";
import { changeTitle, LETTER_WORDS, positionWords } from "./titles";
import { useComments } from "../comments/store";

export const useAnnouncements = create<{ text: string; n: number }>(() => ({ text: "", n: 0 }));

/** Set while announcements of the same moment are being collected (one store update can say several things). */
let joining = false;

/**
 * Says `text` politely. Things said in the same moment (a conflict arriving and the selection moving
 * to it) are joined into one announcement, so that the last does not silence the others.
 */
export function announce(text: string): void {
  if (!text) return;
  if (joining) {
    useAnnouncements.setState((s) => (s.text.endsWith(text) ? s : { text: `${s.text} ${text}`, n: s.n }));
    return;
  }
  joining = true;
  queueMicrotask(() => (joining = false));
  useAnnouncements.setState((s) => ({ text, n: s.n + 1 }));
}

/** The words for the selected item of a file whose text is `text`. */
export function selectionWords(s: Session, item: ReviewItem, text: string): string {
  const { at, total } = positionOf(s, item.id);
  if (item.kind === "change") {
    const blocks = blocksOf(text);
    return positionWords(at, total, LETTER_WORDS[item.entry.letter], changeTitle(item.change, blocks[blockIndex(blocks, item.from)]));
  }
  if (item.kind === "proposal") return positionWords(at, total, item.proposal.author, "proposal, not in the file", "Item");
  if (item.kind === "conflict") return positionWords(at, total, "Outside AMark", "conflict with the file on disk", "Item");
  return `Comment ${item.entry.n} by ${item.comment.author ?? "Anonymous"}`;
}

/** What is new in `now` that has to be said, compared with `before` (the same file). */
export function arrivals(before: Session | undefined, now: Session): string[] {
  if (!before) return [];
  const had = new Set(before.items.map((i) => (i.kind === "proposal" ? `p:${i.proposal.id}` : i.kind)));
  const out: string[] = [];
  for (const i of now.items) {
    if (i.kind === "conflict" && !had.has("conflict")) out.push("Conflict: this file changed outside AMark in the same place as your edits. Choose a version in the margin.");
    if (i.kind === "proposal" && !had.has(`p:${i.proposal.id}`)) out.push(`New proposal ${i.tag} from ${i.proposal.author}, not in the file: ${i.proposal.reason}`);
  }
  return out;
}

export function startAnnouncer(): () => void {
  let last = "";
  const selection = () => {
    const id = useDocuments.getState().activeId;
    const s = id ? useSession.getState().byDoc[id] : undefined;
    const chosen = id ? selectedId(id) : null;
    const item = s?.items.find((i) => i.id === chosen);
    if (!id || !s || !item || !decidable(item.kind)) {
      last = "";
      return;
    }
    const key = `${id}:${item.tag}`;
    if (key === last) return;
    last = key;
    announce(selectionWords(s, item, useDocuments.getState().docs.find((d) => d.id === id)?.text ?? ""));
  };
  const offs = [
    useSession.subscribe((s, before) => {
      const active = useDocuments.getState().activeId;
      if (active && s.byDoc[active] !== before.byDoc[active] && s.byDoc[active]) for (const words of arrivals(before.byDoc[active], s.byDoc[active]!)) announce(words);
      selection();
    }),
    useReview.subscribe(selection),
    useComments.subscribe(selection),
    useProposals.subscribe((s, before) => {
      for (const [path, st] of Object.entries(s.status)) {
        if (st.state === "unapproved" && before.status[path]?.state !== "unapproved") announce(`${basename(path)} was changed outside AMark and is not approved.`);
      }
    }),
  ];
  return () => offs.forEach((off) => off());
}

/** The region itself (and the listeners that fill it, for as long as it is on screen). */
export function Announcer() {
  const { text, n } = useAnnouncements();
  useEffect(() => startAnnouncer(), []);
  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="review-announcer">
      {/* The same words twice in a row are still said twice. */}
      <span key={n}>{text}</span>
    </div>
  );
}
