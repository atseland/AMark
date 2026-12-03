/** Source view: focus mode dims the lines outside the current paragraph; typewriter mode keeps the caret line centred. */
import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { focusOn, onModesChange, paragraphLines, typewriterOn } from "./modes";

const dim = Decoration.line({ class: "cm-dim" });

function build(view: EditorView): DecorationSet {
  if (!focusOn()) return Decoration.none;
  const doc = view.state.doc;
  const blank = (n: number) => doc.line(n).text.trim() === "";
  const [a, b] = paragraphLines(blank, doc.lines, doc.lineAt(view.state.selection.main.head).number);
  const out: Range<Decoration>[] = [];
  for (const r of view.visibleRanges) {
    for (let pos = r.from; pos <= r.to; ) {
      const line = doc.lineAt(pos);
      if (line.number < a || line.number > b) out.push(dim.range(line.from));
      pos = line.to + 1;
    }
  }
  return Decoration.set(out);
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    off: () => void;
    constructor(readonly view: EditorView) {
      this.decorations = build(view);
      this.sync();
      this.off = onModesChange(() => {
        this.sync();
        this.decorations = build(view);
        view.requestMeasure();
        if (typewriterOn()) this.centre();
      });
    }
    sync() {
      this.view.dom.classList.toggle("amark-typewriter", typewriterOn());
    }
    centre() {
      requestAnimationFrame(() => {
        if (this.view.hasFocus) this.view.dispatch({ effects: EditorView.scrollIntoView(this.view.state.selection.main.head, { y: "center" }) });
      });
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || u.viewportChanged) {
        this.decorations = build(u.view);
        if (typewriterOn() && (u.docChanged || u.selectionSet)) this.centre();
      }
    }
    destroy() {
      this.off();
    }
  },
  { decorations: (v) => v.decorations },
);

export const writingExtension: Extension = [plugin];
