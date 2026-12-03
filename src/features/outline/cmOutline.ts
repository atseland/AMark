import { EditorView } from "@codemirror/view";
import type { OutlineNav } from "./types";

/** Outline navigation for the Source view (CodeMirror). */
export function makeCmOutlineNav(view: EditorView): OutlineNav {
  return {
    reveal: (_index, line) => {
      const n = Math.min(Math.max(1, line), view.state.doc.lines);
      const from = view.state.doc.line(n).from;
      view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "start", yMargin: 12 }) });
    },
    subscribe: (cb) => {
      let raf = 0;
      const run = () => {
        raf = 0;
        const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 8);
        cb({ line: view.state.doc.lineAt(block.from).number });
      };
      const on = () => {
        if (!raf) raf = requestAnimationFrame(run);
      };
      view.scrollDOM.addEventListener("scroll", on, { passive: true });
      run();
      return () => {
        view.scrollDOM.removeEventListener("scroll", on);
        if (raf) cancelAnimationFrame(raf);
      };
    },
  };
}
