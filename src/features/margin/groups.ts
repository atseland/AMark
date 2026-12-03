/**
 * Which items of a review share a card. Pure.
 *
 * - Three or more changes in one block are one stack, titled with the block's name (board A7).
 * - In the Source view, what stands on one line is one card keyed to the line (board A12).
 * - (The lane folds cards further when they would be pushed away from their text, `place.ts`.)
 */
import { blockIndex, blockName, blocksOf, lineOf, type Block } from "../review/blocks";
import { STACK_AT } from "../review/decor";
import type { ReviewItem } from "../review/items";

export type GroupKind = "single" | "stack" | "line" | "folded";

export interface Group {
  id: string;
  kind: GroupKind;
  items: ReviewItem[];
  /** Offset of the first item: where the card stands. */
  from: number;
  /** Index of the block the card stands at. */
  block: number;
}

const joinable = (i: ReviewItem) => i.kind === "change" || i.kind === "comment";

export function groupItems(items: readonly ReviewItem[], text: string, view: "formatted" | "source"): { groups: Group[]; blocks: Block[] } {
  const blocks = blocksOf(text);
  const at = (pos: number) => (blocks.length ? blockIndex(blocks, pos) : 0);
  const changes = new Map<number, ReviewItem[]>();
  for (const i of items) {
    if (i.kind !== "change") continue;
    const b = at(i.from);
    changes.set(b, [...(changes.get(b) ?? []), i]);
  }
  const stacked = new Set<string>();
  const groups: Group[] = [];
  for (const [b, list] of changes) {
    if (list.length < STACK_AT) continue;
    list.forEach((i) => stacked.add(i.id));
    groups.push({ id: `stack:${b}`, kind: "stack", items: list, from: list[0]!.from, block: b });
  }
  const rest = items.filter((i) => !stacked.has(i.id));
  const lines = new Map<number, ReviewItem[]>();
  for (const i of rest) {
    if (view !== "source" || !joinable(i)) {
      groups.push({ id: i.id, kind: "single", items: [i], from: i.from, block: at(i.from) });
      continue;
    }
    const line = lineOf(text, i.from);
    lines.set(line, [...(lines.get(line) ?? []), i]);
  }
  for (const [line, list] of lines) {
    const first = list[0]!;
    groups.push(list.length === 1 ? { id: first.id, kind: "single", items: list, from: first.from, block: at(first.from) } : { id: `line:${line}`, kind: "line", items: list, from: first.from, block: at(first.from) });
  }
  return { groups: groups.sort((a, b) => a.from - b.from), blocks };
}

/**
 * May be folded into a neighbour when the cards crowd. Changes, comments and proposals can: a
 * proposal then is a one-line row of the shared card (its tag and title) that opens to its full form
 * when selected, so closely spaced proposals keep to the one-block rule too. A conflict cannot: it
 * waits for an answer and stays a card of its own.
 */
export const canFold = (g: Group): boolean => g.items.every((i) => joinable(i) || i.kind === "proposal");

/** One card of two that stand too close for both to stay at their text. */
export function foldGroups(a: Group, b: Group): Group {
  const items = [...a.items, ...b.items].sort((x, y) => x.from - y.from);
  // A stack that takes in only what holds no change of another block is still that block's stack.
  const stack = [a, b].find((g) => g.kind === "stack");
  const other = stack === a ? b : a;
  if (stack && other.items.every((i) => i.kind !== "change")) return { id: stack.id, kind: "stack", items, from: a.from, block: stack.block };
  return { id: a.id, kind: "folded", items, from: a.from, block: a.block };
}

/** "1 thread, 2 changes". */
export function countWords(items: readonly ReviewItem[]): string {
  const n = (kind: ReviewItem["kind"]) => items.filter((i) => i.kind === kind).length;
  const word = (count: number, one: string) => (count ? `${count} ${count === 1 ? one : `${one}s`}` : "");
  return [word(n("comment"), "thread"), word(n("change"), "change"), word(n("proposal"), "proposal"), word(n("conflict"), "conflict")].filter(Boolean).join(", ");
}

/** The title of a card that holds several items. */
export function groupName(g: Group, blocks: readonly Block[], text: string): string {
  const block = blocks[g.block];
  if (g.kind === "stack" && block) return blockName(block);
  if (g.kind === "line") return `Line ${lineOf(text, g.from)}`;
  return block?.heading ? `${block.heading} · here and below` : "Close together";
}

/**
 * About how tall a card stands while it is not open, for deciding which cards stand too close to
 * stay apart. (An open card pushes the ones after it down for as long as it is open: grouping does
 * not change with the selection.) `brief`: in its one-line form.
 */
export function estimate(g: Group, narrow: boolean, brief: boolean): number {
  if (g.items.length > 1) return g.kind === "line" ? 46 : 84 + 36 * g.items.length;
  const item = g.items[0]!;
  if (item.kind === "proposal") return narrow || brief ? 46 : 250;
  if (item.kind === "conflict") return narrow ? 46 : 340;
  if (narrow || brief) return 46;
  if (item.kind === "comment") return 66 + 20 * (1 + item.comment.replies.length);
  return 80;
}
