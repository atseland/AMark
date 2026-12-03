/**
 * Puts a new Markdown text into the Formatted view by replacing only the part of the document that
 * differs. Replacing everything (Milkdown's `replaceAll`) maps every decoration, the review's
 * highlights and tags among them, out of the document until they are drawn again; this keeps those
 * outside the edited part where they are, and the caret with them.
 */
import type { Ctx } from "@milkdown/kit/ctx";
import { editorViewCtx, parserCtx } from "@milkdown/kit/core";
import { Fragment, Mark, type Node as PmNode } from "@milkdown/kit/prose/model";
import type { EditorState, Transaction } from "@milkdown/kit/prose/state";
import { diffSeqAnchored } from "../review/diff";

/**
 * Two top-level blocks that read the same. A heading's `id` is left out: the parser does not set it
 * (a plugin fills it in afterwards), so every freshly parsed heading would differ from its old self.
 */
function sameBlock(x: PmNode, y: PmNode): boolean {
  if (x.type !== y.type || !x.content.eq(y.content) || !Mark.sameSet(x.marks, y.marks)) return false;
  const keys = new Set([...Object.keys(x.attrs), ...Object.keys(y.attrs)]);
  for (const k of keys) if (k !== "id" && JSON.stringify(x.attrs[k]) !== JSON.stringify(y.attrs[k])) return false;
  return true;
}

/** A key that two blocks share exactly when they read the same (see {@link sameBlock}). */
function blockKey(n: PmNode): string {
  const json = n.toJSON() as { attrs?: Record<string, unknown> };
  if (json.attrs && "id" in json.attrs) json.attrs = { ...json.attrs, id: null };
  return JSON.stringify(json);
}

/**
 * The transaction that turns `state`'s document into `doc` by replacing only the top-level blocks
 * that differ: each stretch of changed blocks is its own step (blocks between two edited ones keep
 * their nodes, so the caret, decorations and comment anchors in them stay), all in one transaction,
 * so one Undo takes the whole update back. Null when every block reads the same.
 */
export function changedPartTr(state: EditorState, doc: PmNode): Transaction | null {
  const a = state.doc;
  const b = doc;
  let head = 0;
  while (head < a.childCount && head < b.childCount && sameBlock(a.child(head), b.child(head))) head++;
  let tail = 0;
  while (tail < a.childCount - head && tail < b.childCount - head && sameBlock(a.child(a.childCount - 1 - tail), b.child(b.childCount - 1 - tail))) tail++;
  if (head === a.childCount && head === b.childCount) return null;
  const keysA: string[] = [];
  const keysB: string[] = [];
  for (let k = head; k < a.childCount - tail; k++) keysA.push(blockKey(a.child(k)));
  for (let k = head; k < b.childCount - tail; k++) keysB.push(blockKey(b.child(k)));
  // Over the diff budget the blocks are cut at unchanged ones that occur once (round 3, item 11).
  const edits = diffSeqAnchored(keysA, keysB);
  const offsets: number[] = [0];
  for (let k = 0; k < a.childCount; k++) offsets.push(offsets[k]! + a.child(k).nodeSize);
  const tr = state.tr;
  // Right to left: each step leaves the positions of the ones before it as they were.
  for (const e of [...edits].reverse()) {
    const blocks: PmNode[] = [];
    for (let k = head + e.bFrom; k < head + e.bTo; k++) blocks.push(b.child(k));
    tr.replaceWith(offsets[head + e.aFrom]!, offsets[head + e.aTo]!, Fragment.from(blocks));
  }
  return tr;
}

export function replaceChanged(markdown: string) {
  return (ctx: Ctx): void => {
    const view = ctx.get(editorViewCtx);
    const doc = ctx.get(parserCtx)(markdown);
    if (!doc) return;
    const tr = changedPartTr(view.state, doc);
    if (tr) view.dispatch(tr);
  };
}
