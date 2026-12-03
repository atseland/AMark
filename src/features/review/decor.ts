/**
 * What both editor views draw of a review besides the washes: the tags (focusable buttons that
 * select the card), proposals as dashed text that is not in the file, the place of a conflict, and
 * the bar beside a block whose changes are stacked into one card.
 */
import { useDocuments } from "../../stores/documents";
import { useComments } from "../comments/store";
import { readableCitations } from "../sources/readable";
import { stripMarkers } from "../comments/markers";
import { blockIndex, blocksOf, type Block } from "./blocks";
import { commentItemId, type ReviewItem } from "./items";
import { selectItem, useSession, getSession } from "./session";
import { useReview } from "./store";
import { changeName, letterClass, verbOf } from "./titles";

/** Changes of one block from which they are stacked into one card (M9). */
export const STACK_AT = 3;

/** The blocks of `text` that hold at least `STACK_AT` of the changes. */
export function stackedBlocks(text: string, changes: ReadonlyArray<{ from: number }>): Block[] {
  if (changes.length < STACK_AT) return [];
  const blocks = blocksOf(text);
  if (!blocks.length) return [];
  const count = new Map<number, number>();
  for (const c of changes) {
    const i = blockIndex(blocks, c.from);
    count.set(i, (count.get(i) ?? 0) + 1);
  }
  return [...count].filter(([, n]) => n >= STACK_AT).map(([i]) => blocks[i]!);
}

export function itemName(item: ReviewItem): string {
  switch (item.kind) {
    case "change":
      return changeName(item.entry.letter, item.entry.n, item.change);
    case "proposal": {
      const part = item.parts[0];
      const what = part ? `, ${verbOf(part) === "changed" ? "changed spacing" : `${verbOf(part)} text`}` : ", out of date";
      return `Proposal ${item.entry.n} from ${item.proposal.author}${what}, not in the file`;
    }
    case "conflict":
      return "Conflict with the file on disk";
    case "comment":
      return `Comment ${item.entry.n} by ${item.comment.author ?? "Anonymous"}`;
  }
}

export const tagClass = (item: ReviewItem): string => `am-tag-${item.kind === "proposal" ? "proposal" : letterClass(item.entry.letter)}`;

export interface Drawn {
  open: boolean;
  items: ReviewItem[];
  /** The selected item's id. */
  selected: string | null;
}

export function drawn(docId: string): Drawn {
  const s = getSession(docId);
  const change = useReview.getState().byDoc[docId]?.focusedId ?? null;
  const comment = useComments.getState().focused[docId];
  return { open: s?.open ?? false, items: s?.items ?? [], selected: s?.picked ?? change ?? (comment ? commentItemId(comment) : null) };
}

const signature = (d: Drawn) => `${d.open}|${d.selected}|${d.items.map((i) => `${i.id}:${i.tag}:${i.from}:${i.to}`).join(",")}`;

/** Calls `draw` when what is drawn of this file's review changes. */
export function subscribeDrawn(docId: string, draw: () => void): () => void {
  let last = signature(drawn(docId));
  const check = () => {
    const now = signature(drawn(docId));
    if (now === last) return;
    last = now;
    draw();
  };
  const offs = [useSession.subscribe(check), useReview.subscribe(check), useComments.subscribe(check)];
  return () => offs.forEach((off) => off());
}

/** The button of a tag. Its listeners know the tag, not the item's id of the moment. */
export function tagButton(docId: string, item: ReviewItem, selected: boolean): HTMLElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `am-tag am-tag-btn ${tagClass(item)}`;
  b.textContent = item.tag;
  b.dataset.tag = item.tag;
  b.contentEditable = "false";
  paintTag(b, item, selected);
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    pressTag(docId, b.dataset.tag!);
  });
  return b;
}

export function paintTag(b: HTMLElement, item: ReviewItem, selected: boolean): void {
  b.setAttribute("aria-label", itemName(item));
  b.setAttribute("aria-pressed", String(selected));
  b.title = itemName(item);
}

export function pressTag(docId: string, tag: string): void {
  const item = getSession(docId)?.items.find((i) => i.tag === tag);
  if (!item) return;
  selectItem(docId, item.id);
  if (item.kind === "comment") useComments.getState().setPopover(docId, item.comment.id);
}

/** Keeps the tags that stayed on screen telling the truth (a reused element is not redrawn). */
export function repaintTags(root: ParentNode, docId: string): void {
  const d = drawn(docId);
  root.querySelectorAll<HTMLElement>("button.am-tag-btn[data-tag]").forEach((b) => {
    const item = d.items.find((i) => i.tag === b.dataset.tag);
    if (item) paintTag(b, item, d.selected === item.id);
  });
}

/** Proposed text as it reads: no markers, no block syntax at the front of its lines. */
export function proposedPreview(text: string): { text: string; block: boolean } {
  const block = /^\s*\n/.test(text) || /^\s*(?:[-*+]|\d+[.)]|#{1,6})\s/.test(text);
  const plain = readableCitations(stripMarkers(text))
    .replace(/^[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)[ \t]+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .trim();
  return { text: plain.length > 1200 ? `${plain.slice(0, 1200)}…` : plain, block };
}

/** The dashed box of proposed text with its tag and the words that say it is not in the file. */
export function proposalGhost(docId: string, item: Extract<ReviewItem, { kind: "proposal" }>, part: { newText: string; oldText: string }, first: boolean, selected: boolean): HTMLElement {
  const shown = proposedPreview(part.newText);
  const wrap = document.createElement("span");
  wrap.className = `am-ghost${shown.block ? " am-ghost-block" : ""}${selected ? " am-cur" : ""}`;
  wrap.contentEditable = "false";
  wrap.dataset.proposal = item.tag;
  const text = document.createElement("span");
  text.className = "am-ghost-text";
  text.textContent = shown.text || "(removes the marked text)";
  wrap.append(text);
  if (first) {
    wrap.append(tagButton(docId, item, selected));
    const note = document.createElement("span");
    note.className = "am-ghost-note";
    note.textContent = "proposed, not in the file";
    wrap.append(note);
  }
  return wrap;
}

export const docText = (docId: string): string | undefined => useDocuments.getState().docs.find((d) => d.id === docId)?.text;
