/** ProseMirror (Milkdown) review decorations, positioned by aligning the Markdown source with the rendered text. */
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import { $prose } from "@milkdown/kit/utils";
import { useDocuments } from "../../stores/documents";
import { align, posEnd, posStart, posWidget, type Alignment } from "./align";
import { deletedPreview, originClass, showsDeletion } from "./sourceExtension";
import { originHint } from "./words";
import { focusChange } from "./service";
import { useReview } from "./store";
import { drawn, proposalGhost, repaintTags, stackedBlocks, subscribeDrawn, tagButton } from "./decor";
import { partPlace, type ReviewItem } from "./items";
import { endOfWords } from "./blocks";
import { parseComments } from "../comments/markers";

export const reviewKey = new PluginKey<DecorationSet>("amark-review");

/** Rendered text of a document with a position for every character. */
export function projectDoc(doc: PmNode): { P: string; pPos: number[] } {
  let P = "";
  const pPos: number[] = [];
  let first = true;
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (!first) {
        P += "\n";
        pPos.push(pos);
      }
      first = false;
      return true;
    }
    if (node.isText) {
      const t = node.text ?? "";
      for (let i = 0; i < t.length; i++) {
        P += t[i];
        pPos.push(pos + i);
      }
      return false;
    }
    if (node.type.name === "html") {
      const v = String(node.attrs.value ?? "");
      for (let i = 0; i < v.length; i++) {
        P += v[i];
        pPos.push(pos);
      }
      return false;
    }
    // A footnote reference has no text of its own: its label stands for it, so that a change made
    // of a reference is drawn (and tagged) at the reference, not at the next text there is.
    if (node.type.name === "footnote_reference") {
      const label = String(node.attrs.label ?? "");
      for (let i = 0; i < label.length; i++) {
        P += label[i];
        pPos.push(pos);
      }
      return false;
    }
    if (node.type.name === "hardbreak" || node.type.name === "hard_break") {
      P += "\n";
      pPos.push(pos);
    }
    return true;
  });
  return { P, pPos };
}

function at(al: Alignment, k: number, size: number, M = "", widget = false): number {
  const s = widget ? posWidget(al, M, k, -1) : posStart(al, k, -1);
  if (s >= 0) return s;
  return posEnd(al, k, Math.max(1, size - 1));
}

const aligned = new WeakMap<PmNode, { text: string; al: Alignment }>();

function alignmentOf(doc: PmNode, text: string): Alignment {
  const hit = aligned.get(doc);
  if (hit && hit.text === text) return hit.al;
  const { P, pPos } = projectDoc(doc);
  const al = align(P, pPos, text);
  aligned.set(doc, { text, al });
  return al;
}

/** Viewport y of offsets of the Markdown `text` in the Formatted view (null where it cannot say). */
export function formattedAnchors(view: EditorView, text: string, positions: readonly number[]): Array<number | null> {
  const al = alignmentOf(view.state.doc, text);
  const size = view.state.doc.content.size;
  return positions.map((p) => {
    try {
      return view.coordsAtPos(Math.min(size, Math.max(0, at(al, p, size)))).top;
    } catch {
      return null;
    }
  });
}

/** Where comment anchors begin and end, as positions: the view cuts a decoration's spans there. */
function commentCuts(text: string, al: Alignment, size: number): number[] {
  if (!text.includes("<!--amark")) return [];
  return parseComments(text).flatMap((c) => [at(al, c.anchorFrom, size), posEnd(al, c.anchorTo, 0)]);
}

/** The text of [a, b) in pieces: one per text node, cut again at `cuts`; `block` tells the lines apart. */
export function focusPieces(doc: PmNode, a: number, b: number, cuts: readonly number[]): Array<{ from: number; to: number; block: number }> {
  const out: Array<{ from: number; to: number; block: number }> = [];
  doc.nodesBetween(a, b, (node, pos) => {
    // An inline atom (a footnote reference) has no text of its own: it is one piece, whole.
    if (node.isInline && node.isLeaf && !node.isText) {
      if (pos >= a && pos + node.nodeSize <= b) out.push({ from: pos, to: pos + node.nodeSize, block: doc.resolve(pos).before() });
      return false;
    }
    if (!node.isText) return true;
    let from = Math.max(a, pos);
    const to = Math.min(b, pos + node.nodeSize);
    const block = doc.resolve(from).before();
    for (const cut of [...new Set(cuts)].filter((x) => x > from && x < to).sort((x, y) => x - y)) {
      out.push({ from, to: cut, block });
      from = cut;
    }
    if (to > from) out.push({ from, to, block });
    return false;
  });
  return out;
}

function build(doc: PmNode, docId: string): DecorationSet {
  const r = useReview.getState().byDoc[docId];
  const text = useDocuments.getState().docs.find((d) => d.id === docId)?.text;
  const view = drawn(docId);
  if (!r || !r.loaded || (!r.changes.length && !r.spot && !view.open) || text === undefined) return DecorationSet.empty;
  const al = alignmentOf(doc, text);
  const size = doc.content.size;
  const decos: Decoration[] = [];
  let selectedBox: { a: number; b: number; attrs: Record<string, string>; joined: boolean } | null = null;
  if (r.spot) {
    const a = at(al, r.spot.from, size);
    const b = posEnd(al, r.spot.to, a);
    if (b > a) decos.push(Decoration.inline(a, b, { class: "am-spot", "data-spot": "" }));
  }
  // The changes the selected one is decided with (the other half of a footnote) are marked too.
  // So are the ones its "Accept A1 and A2" would take along (round 5, item 5).
  const focused = r.changes.find((c) => c.id === r.focusedId);
  const partners = new Set([...(focused?.partners ?? []), ...(focused?.joint ?? [])]);
  for (const c of r.changes) {
    const focus = c.id === r.focusedId;
    const partner = partners.has(c.id);
    const a = at(al, c.curFrom, size);
    const deleted = showsDeletion(c);
    let inserted = false;
    if (c.newText) {
      const b = posEnd(al, c.curTo, a);
      if (b > a) {
        const attrs = { "data-change": c.id, title: originHint(c) };
        const cls = `am-ins am-ins-${originClass(c)}${partner ? " am-partner" : ""}`;
        if (!focus) decos.push(Decoration.inline(a, b, { ...attrs, class: cls }));
        else {
          inserted = true;
          selectedBox = { a, b, attrs: { ...attrs, class: `${cls} am-focus` }, joined: deleted };
        }
      }
    }
    if (deleted) {
      const joined = focus && inserted;
      const dom = () => {
        const s = document.createElement("del");
        s.className = `am-del am-del-${originClass(c)}${focus ? " am-focus" : ""}${partner ? " am-partner" : ""}${joined ? " am-open-end" : ""}`;
        s.dataset.change = c.id;
        s.title = `Removed · ${originHint(c)}`;
        s.textContent = deletedPreview(c.oldText, c.newText.trim() !== "");
        return s;
      };
      const w = c.newText ? a : at(al, c.curFrom, size, text, true);
      decos.push(Decoration.widget(w, dom, { side: -2, key: `del-${c.id}-${focus ? (joined ? 2 : 1) : 0}-${partner ? "p" : ""}-${c.oldText.length}` }));
    }
  }
  if (view.open) {
    const tag = (item: ReviewItem, pos: number) =>
      decos.push(Decoration.widget(pos, () => tagButton(docId, item, view.selected === item.id), { side: -1, key: `tag-${item.tag}-${item.id}`, marks: [], stopEvent: () => true, ignoreSelection: true }));
    for (const item of view.items) {
      const selected = view.selected === item.id;
      if (item.kind === "change") {
        const c = item.change;
        const a = at(al, c.curFrom, size);
        if (c.newText) tag(item, Math.max(a, posEnd(al, endOfWords(text, c.curFrom, c.curTo), a)));
        else tag(item, at(al, c.curFrom, size, text, true));
      } else if (item.kind === "proposal") {
        item.parts.forEach((part, i) => {
          const place = partPlace(text, part);
          const a = at(al, part.from, size);
          const b = place.from !== part.from ? posEnd(al, place.to, 0) : place.to > place.from ? Math.max(a, posEnd(al, place.to, a)) : a;
          if (part.oldText && b > a) decos.push(Decoration.inline(a, b, { class: "am-prop-old" }));
          decos.push(Decoration.widget(b, () => proposalGhost(docId, item, part, i === 0, selected), { side: 1, key: `prop-${item.tag}-${i}-${selected}-${part.newText}`, marks: [], stopEvent: () => true, ignoreSelection: true }));
        });
      } else if (item.kind === "conflict") {
        const a = at(al, item.from, size);
        const b = Math.max(a, posEnd(al, item.to, a));
        // One frame round each block of the passage (an inline mark would frame every run of text in it).
        doc.nodesBetween(a, Math.max(a, b), (node, pos) => {
          if (!node.isTextblock) return true;
          decos.push(Decoration.node(pos, pos + node.nodeSize, { class: `am-conflict${selected ? " am-cur" : ""}`, "data-conflict": "" }));
          return false;
        });
        tag(item, b);
      }
    }
    for (const block of stackedBlocks(text, view.items.filter((i) => i.kind === "change"))) {
      const $pos = doc.resolve(Math.min(size, at(al, block.from, size)));
      if ($pos.depth > 0 && $pos.parent.isTextblock) decos.push(Decoration.node($pos.before(), $pos.after(), { class: "am-block-bar" }));
    }
  }
  // The selected change is one box: drawn piece by piece where the view cuts its text anyway (text
  // nodes, comment anchors, widgets such as tags), with the edges between the pieces left open
  // (`am-open-*`, index.css). A deletion drawn before it is the box's first piece.
  if (selectedBox) {
    const { a, b, attrs, joined } = selectedBox;
    const cuts = [...commentCuts(text, al, size), ...decos.filter((d) => d.from === d.to).map((d) => d.from)];
    const pieces = focusPieces(doc, a, b, cuts);
    pieces.forEach((p, i) => {
      const open = [(i > 0 && pieces[i - 1]!.block === p.block) || (i === 0 && joined) ? "am-open-start" : "", i < pieces.length - 1 && pieces[i + 1]!.block === p.block ? "am-open-end" : ""].filter(Boolean).join(" ");
      decos.push(Decoration.inline(p.from, p.to, { ...attrs, class: `${attrs.class}${open ? ` ${open}` : ""}` }));
    });
  }
  return DecorationSet.create(doc, decos);
}

export function reviewFormattedPlugin(docId: string) {
  return $prose(
    () =>
      new Plugin<DecorationSet>({
        key: reviewKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, old, _o, state) => {
            if (tr.getMeta(reviewKey)) return build(state.doc, docId);
            return tr.docChanged ? old.map(tr.mapping, tr.doc) : old;
          },
        },
        props: {
          decorations: (state) => reviewKey.getState(state),
          handleDOMEvents: {
            click: (_v, e) => {
              const el = (e.target as HTMLElement | null)?.closest?.("[data-change]") as HTMLElement | null;
              if (el?.dataset.change) focusChange(docId, el.dataset.change);
              return false;
            },
          },
        },
        view: (view: EditorView) => {
          let last = useReview.getState().byDoc[docId];
          let timer: ReturnType<typeof setTimeout> | undefined;
          let queued = false;
          const push = () => {
            if (queued) return;
            queued = true;
            queueMicrotask(() => {
              queued = false;
              if (view.isDestroyed) return;
              view.dispatch(view.state.tr.setMeta(reviewKey, true));
              repaintTags(view.dom, docId);
            });
          };
          if (last?.changes.length || drawn(docId).open) push();
          const offReview = useReview.subscribe((s) => {
            const cur = s.byDoc[docId];
            if (cur !== last && (cur?.rev !== last?.rev || cur?.focusedId !== last?.focusedId || cur?.spot !== last?.spot)) push();
            last = cur;
          });
          const offDrawn = subscribeDrawn(docId, push);
          const off = () => {
            offReview();
            offDrawn();
          };
          return {
            // The rendered document changed under the decorations (typing, a switch from the other view,
            // an outside merge): between rebuilds they are only mapped, so rebuild once things settle.
            update: (v, prev) => {
              if (v.state.doc === prev.doc) return;
              clearTimeout(timer);
              timer = setTimeout(() => {
                if (!v.isDestroyed) v.dispatch(v.state.tr.setMeta(reviewKey, true));
              }, 220);
            },
            destroy: () => {
              clearTimeout(timer);
              off();
            },
          };
        },
      }),
  );
}
