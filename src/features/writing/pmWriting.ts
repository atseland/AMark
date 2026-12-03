/** Formatted view: focus mode (dim every block but the current one) and typewriter mode (caret line stays centred). */
import { Plugin, PluginKey, type EditorState } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import { $prose } from "@milkdown/kit/utils";
import { centreDelta, focusOn, onModesChange, typewriterOn } from "./modes";

const key = new PluginKey("amark-writing");

/** Node decorations that dim every textblock / atom the selection does not touch (containers are descended into). */
export function dimDecorations(state: EditorState): DecorationSet {
  const { from, to, empty } = state.selection;
  const hit = (start: number, end: number) => (empty ? start <= from && from <= end : start < to && end > from);
  const decos: Decoration[] = [];
  const walk = (parent: PmNode, base: number) => {
    parent.forEach((child, offset) => {
      const start = base + offset;
      const end = start + child.nodeSize;
      if (hit(start, end)) {
        if (!child.isTextblock && !child.isAtom && child.childCount > 0 && !child.type.spec.code) walk(child, start + 1);
      } else {
        decos.push(Decoration.node(start, end, { class: "amark-dim" }));
      }
    });
  };
  walk(state.doc, 0);
  return DecorationSet.create(state.doc, decos);
}

function centre(view: EditorView): void {
  if (!view.hasFocus()) return;
  const scroller = view.dom.closest<HTMLElement>(".overflow-y-auto");
  if (!scroller) return;
  const c = view.coordsAtPos(view.state.selection.head);
  const r = scroller.getBoundingClientRect();
  const d = centreDelta(c.top, c.bottom - c.top, r.top, r.height);
  if (Math.abs(d) > 2) scroller.scrollTop += d;
}

export const writingModes = $prose(
  () =>
    new Plugin({
      key,
      props: {
        decorations: (state) => (focusOn() ? dimDecorations(state) : null),
      },
      view(view) {
        const apply = () => {
          view.dom.classList.toggle("amark-focus", focusOn());
          view.dom.classList.toggle("amark-typewriter", typewriterOn());
          view.dispatch(view.state.tr.setMeta(key, "modes"));
          if (typewriterOn()) requestAnimationFrame(() => centre(view));
        };
        view.dom.classList.toggle("amark-focus", focusOn());
        view.dom.classList.toggle("amark-typewriter", typewriterOn());
        const off = onModesChange(apply);
        return {
          update(v, prev) {
            if (!typewriterOn()) return;
            if (prev.selection.eq(v.state.selection) && prev.doc.eq(v.state.doc)) return;
            requestAnimationFrame(() => centre(v));
          },
          destroy: off,
        };
      },
    }),
);
