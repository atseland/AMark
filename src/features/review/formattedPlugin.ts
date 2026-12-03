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

function build(doc: PmNode, docId: string): DecorationSet {
  const r = useReview.getState().byDoc[docId];
  const text = useDocuments.getState().docs.find((d) => d.id === docId)?.text;
  if (!r || !r.loaded || (!r.changes.length && !r.spot) || text === undefined) return DecorationSet.empty;
  const { P, pPos } = projectDoc(doc);
  const al = align(P, pPos, text);
  const size = doc.content.size;
  const decos: Decoration[] = [];
  if (r.spot) {
    const a = at(al, r.spot.from, size);
    const b = posEnd(al, r.spot.to, a);
    if (b > a) decos.push(Decoration.inline(a, b, { class: "am-spot", "data-spot": "" }));
  }
  for (const c of r.changes) {
    const focus = c.id === r.focusedId;
    const a = at(al, c.curFrom, size);
    if (c.newText) {
      const b = posEnd(al, c.curTo, a);
      if (b > a) {
        decos.push(Decoration.inline(a, b, { class: `am-ins am-ins-${originClass(c)}${focus ? " am-focus" : ""}`, "data-change": c.id, title: originHint(c) }));
      }
    }
    if (showsDeletion(c)) {
      const dom = () => {
        const s = document.createElement("del");
        s.className = `am-del am-del-${originClass(c)}${focus ? " am-focus" : ""}`;
        s.dataset.change = c.id;
        s.title = `Removed · ${originHint(c)}`;
        s.textContent = deletedPreview(c.oldText, c.newText.trim() !== "");
        return s;
      };
      const w = c.newText ? a : at(al, c.curFrom, size, text, true);
      decos.push(Decoration.widget(w, dom, { side: -1, key: `del-${c.id}-${focus ? 1 : 0}-${c.oldText.length}` }));
    }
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
          const push = () =>
            queueMicrotask(() => {
              if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(reviewKey, true));
            });
          if (last?.changes.length) push();
          const off = useReview.subscribe((s) => {
            const cur = s.byDoc[docId];
            if (cur !== last && (cur?.rev !== last?.rev || cur?.focusedId !== last?.focusedId || cur?.spot !== last?.spot)) push();
            last = cur;
          });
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
