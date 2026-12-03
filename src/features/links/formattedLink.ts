/** "Insert link" in the Formatted view: a link mark. */
import { sanitizeLinkHref } from "@milkdown/kit/preset/commonmark";
import type { Mark, MarkType } from "@milkdown/kit/prose/model";
import { TextSelection, type EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { looksLikeAddress, type LinkTarget, type LinkValue } from "./linkEdit";

/** The unbroken run of one link around [from, to] inside a paragraph. */
function linkAround(state: EditorState, type: MarkType, from: number, to: number): { from: number; to: number; mark: Mark } | null {
  const $from = state.doc.resolve(from);
  const parent = $from.parent;
  const base = $from.start();
  const runs: Array<{ from: number; to: number; mark: Mark }> = [];
  parent.forEach((child, offset) => {
    const mark = type.isInSet(child.marks);
    if (!mark) return;
    const start = base + offset;
    const last = runs[runs.length - 1];
    if (last && last.to === start && last.mark.eq(mark)) last.to = start + child.nodeSize;
    else runs.push({ from: start, to: start + child.nodeSize, mark });
  });
  return runs.find((r) => (from === to ? from > r.from && from < r.to : from >= r.from && to <= r.to)) ?? null;
}

/** The link around the selection, else the selection itself; null across paragraphs and in code. */
export function formattedLinkAt(state: EditorState): LinkTarget | null {
  const type = state.schema.marks.link;
  const { $from, $to, from, to } = state.selection;
  if (!type || !$from.sameParent($to) || !$from.parent.inlineContent || !$from.parent.type.allowsMarkType(type)) return null;
  const link = linkAround(state, type, from, to);
  const at = link ?? { from, to };
  const text = state.doc.textBetween(at.from, at.to);
  return {
    from: at.from,
    to: at.to,
    original: text,
    text,
    href: link ? String(link.mark.attrs.href ?? "") : looksLikeAddress(text) ? text.trim() : "",
    existing: link !== null,
  };
}

/** The transaction that writes the link; null when the text there is no longer what was read. Throws on an unsafe address. */
export function formattedLinkTr(state: EditorState, target: LinkTarget, value: LinkValue): Transaction | null {
  const type = state.schema.marks.link;
  if (!type || target.to > state.doc.content.size || state.doc.textBetween(target.from, target.to) !== target.original) return null;
  const { from, to } = target;
  const wanted = value.href.trim();
  const href = wanted ? sanitizeLinkHref(wanted) : "";
  if (wanted && !href) throw new Error("That kind of address cannot be linked.");
  const old = target.existing ? linkAround(state, type, from, to)?.mark : undefined;
  const link = href ? type.create({ href, title: old?.attrs.title ?? null }) : null;
  const text = value.text || href;
  const tr = state.tr;
  let end = to;
  if (text === target.text && from < to) {
    // The words stay: their other formatting does too.
    tr.removeMark(from, to, type);
    if (link) tr.addMark(from, to, link);
  } else if (text) {
    const marks = (state.doc.resolve(from).nodeAfter?.marks ?? []).filter((m) => m.type !== type);
    tr.replaceWith(from, to, state.schema.text(text, link ? [...marks, link] : marks));
    end = from + text.length;
  }
  // Typing after the link is plain text.
  return tr.setSelection(TextSelection.create(tr.doc, end)).removeStoredMark(type).scrollIntoView();
}
