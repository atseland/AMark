import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import type { OutlineNav } from "./types";
import { scrollMotion } from "../../lib/motion";

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return document.documentElement;
}

/**
 * Positions of the headings the outline counts, in document order: those with something to read.
 * (The same rule as `extractHeadings`, so heading number N is the same one in both: HTML such as a
 * comment marker is not text, an image's alternative text is.)
 */
export function pmHeadingPositions(doc: PmNode): number[] {
  const out: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "heading") return true;
    const text = node.textBetween(0, node.content.size, "", (leaf) => (leaf.type.name === "html" ? "" : String(leaf.attrs.alt ?? leaf.attrs.value ?? "")));
    if (text.trim()) out.push(pos);
    return false;
  });
  return out;
}

/** Outline navigation for the Formatted view (ProseMirror DOM). */
export function makePmOutlineNav(getView: () => EditorView): OutlineNav {
  const headings = () => {
    const view = getView();
    return pmHeadingPositions(view.state.doc).map((pos) => view.nodeDOM(pos) as HTMLElement);
  };
  return {
    reveal: (index) => {
      const view = getView();
      const el = headings()[index];
      if (!el) return;
      try {
        const pos = view.posAtDOM(el, 0);
        view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))));
      } catch {
        /* the selection is a nicety; scrolling below is what matters */
      }
      const box = scrollParent(el);
      const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12;
      box.scrollTo({ top, behavior: scrollMotion() });
    },
    subscribe: (cb) => {
      const box = scrollParent(getView().dom as HTMLElement);
      const target: EventTarget = box === document.documentElement ? window : box;
      let raf = 0;
      const run = () => {
        raf = 0;
        const limit = (box === document.documentElement ? 0 : box.getBoundingClientRect().top) + 48;
        const list = headings();
        let at = -1;
        for (let i = 0; i < list.length; i++) {
          if (list[i]!.getBoundingClientRect().top <= limit) at = i;
          else break;
        }
        cb({ index: at });
      };
      const on = () => {
        if (!raf) raf = requestAnimationFrame(run);
      };
      target.addEventListener("scroll", on, { passive: true });
      run();
      return () => {
        target.removeEventListener("scroll", on);
        if (raf) cancelAnimationFrame(raf);
      };
    },
  };
}
