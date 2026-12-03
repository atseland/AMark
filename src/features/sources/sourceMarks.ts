/**
 * Source view: the `[^amark-…]` tokens of citations carry a status mark. A click on one (reference
 * or the start of its definition), or Enter with the caret inside it, opens the source viewer; the caret is placed as usual. After an
 * edit the marks move with the text and are re-read a moment later (longer for large documents).
 */
import { Prec, StateEffect, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { scanCitations } from "./citations";
import { markOf, openCitation } from "./marks";
import { ensureStatuses, useSources } from "./status";
import { scanDelay } from "./store";
import "./citations.css";

const refresh = StateEffect.define<null>();

class Dot extends WidgetType {
  constructor(
    readonly label: string,
    readonly status: string,
    readonly title: string,
  ) {
    super();
  }
  eq(o: Dot) {
    return o.label === this.label && o.status === this.status && o.title === this.title;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = `cm-cite-dot amark-cite-${this.status}`;
    s.dataset.cite = this.label;
    s.title = this.title;
    s.setAttribute("role", "button");
    s.tabIndex = 0;
    s.setAttribute("aria-label", `Citation ${this.status}: open the captured copy`);
    s.setAttribute("aria-keyshortcuts", "Enter");
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

function build(text: string): { decorations: DecorationSet; signature: string } {
  const list = scanCitations(text);
  if (!list.length) return { decorations: Decoration.none, signature: "" };
  void ensureStatuses(list);
  const items: Range<Decoration>[] = [];
  const signature: string[] = [];
  for (const c of list) {
    const m = markOf(c);
    signature.push(c.label, m.status, m.title);
    for (const r of [c.defLabel, ...c.refs]) {
      items.push(Decoration.mark({ class: `cm-cite amark-cite-${m.status}`, attributes: { "data-cite": c.label, title: m.title } }).range(r.from, r.to));
      items.push(Decoration.widget({ widget: new Dot(c.label, m.status, m.title), side: 1 }).range(r.to));
    }
  }
  return { decorations: Decoration.set(items, true), signature: signature.join("\u0001") };
}

export function citationSourceExtension(): Extension {
  const marks = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private signature: string;
      private timer: ReturnType<typeof setTimeout> | undefined;
      private queued = false;
      private gone = false;
      private off: () => void;

      constructor(readonly view: EditorView) {
        const first = build(view.state.doc.toString());
        this.decorations = first.decorations;
        this.signature = first.signature;
        this.off = useSources.subscribe(() => this.signature && this.queue());
      }

      /** A status arrived: redraw, if it changes anything shown here. */
      private queue() {
        if (this.queued) return;
        this.queued = true;
        queueMicrotask(() => {
          this.queued = false;
          if (this.gone) return;
          if (build(this.view.state.doc.toString()).signature !== this.signature) this.view.dispatch({ effects: refresh.of(null) });
        });
      }

      update(u: ViewUpdate) {
        if (u.transactions.some((t) => t.effects.some((e) => e.is(refresh)))) {
          clearTimeout(this.timer);
          const next = build(u.state.doc.toString());
          this.decorations = next.decorations;
          this.signature = next.signature;
        } else if (u.docChanged) {
          this.decorations = this.decorations.map(u.changes);
          clearTimeout(this.timer);
          this.timer = setTimeout(() => !this.gone && this.view.dispatch({ effects: refresh.of(null) }), scanDelay(u.state.doc.length));
        }
      }

      destroy() {
        this.gone = true;
        clearTimeout(this.timer);
        this.off();
      }
    },
    { decorations: (v) => v.decorations },
  );
  /** The citation Enter means: the mark that has the keyboard, or the reference the caret is inside. */
  const entered = (e: KeyboardEvent, view: EditorView) => {
    const dot = (e.target as Element | null)?.closest?.(".cm-cite-dot[data-cite]");
    // The dot is a button: Space presses it too.
    if ((e.key !== "Enter" && !(e.key === " " && dot)) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing) return undefined;
    const list = () => scanCitations(view.state.doc.toString());
    if (dot) return list().find((c) => c.label === dot.getAttribute("data-cite"));
    const { main } = view.state.selection;
    if (!main.empty) return undefined;
    // Strictly inside the token: at its edges Enter starts a new line as it always does.
    return list().find((c) => [c.defLabel, ...c.refs].some((r) => main.head > r.from && main.head < r.to));
  };
  const keys = Prec.highest(
    EditorView.domEventHandlers({
      keydown(e, view) {
        const c = entered(e, view);
        if (!c) return false;
        e.preventDefault();
        openCitation(c);
        return true;
      },
    }),
  );
  const clicks = EditorView.domEventHandlers({
    click(e, view) {
      if (e.button !== 0 || e.metaKey || e.altKey || e.shiftKey || !view.state.selection.main.empty) return false;
      const label = (e.target as Element | null)?.closest?.("[data-cite]")?.getAttribute("data-cite");
      const c = label ? scanCitations(view.state.doc.toString()).find((x) => x.label === label) : undefined;
      if (c) openCitation(c);
      return false;
    },
  });
  return [marks, keys, clicks];
}
