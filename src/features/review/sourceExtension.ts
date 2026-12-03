/** CodeMirror review decorations: insertions highlighted by origin, deletions as struck-through widgets. */
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { useReview } from "./store";
import { focusChange } from "./service";
import type { Change } from "./changes";
import { originClass, originHint, trimmedPreview } from "./words";
import { readableCitations } from "../sources/readable";

export { originClass };

/**
 * Removed text as drawn in the editor: without trailing line breaks, a bare break as ⏎. Where new
 * text took its place (`replaced`) a break removed in front of it shows too; a plain removal of
 * lines needs no mark for the break before them.
 */
export function deletedPreview(text: string, replaced = false): string {
  return trimmedPreview(readableCitations(text), replaced) || "⏎";
}

/**
 * Is there removed text to draw? Not when it was only white space that the new text still holds: two
 * insertions either side of a line break (a footnote behind the last paragraph and its definition)
 * are one change that "replaces" the break, and a struck-through ⏎ would claim a removal.
 */
export function showsDeletion(c: Pick<Change, "oldText" | "newText">): boolean {
  return c.oldText !== "" && !(c.oldText.trim() === "" && c.newText.includes(c.oldText));
}

class DeletedWidget extends WidgetType {
  constructor(
    readonly c: Change,
    readonly focused: boolean,
  ) {
    super();
  }
  eq(o: DeletedWidget) {
    return o.c.id === this.c.id && o.c.oldText === this.c.oldText && o.focused === this.focused && o.c.origin === this.c.origin;
  }
  toDOM() {
    const s = document.createElement("del");
    s.className = `am-del am-del-${originClass(this.c)}${this.focused ? " am-focus" : ""}`;
    s.dataset.change = this.c.id;
    s.title = `Removed · ${originHint(this.c)}`;
    s.textContent = deletedPreview(this.c.oldText, this.c.newText.trim() !== "");
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

type Spot = { from: number; to: number } | null | undefined;

const setChanges = StateEffect.define<{ changes: Change[]; focusedId: string | null; spot: Spot }>();

function make(changes: Change[], focusedId: string | null, size: number, spot: Spot): DecorationSet {
  const items: Array<ReturnType<Decoration["range"]>> = [];
  if (spot) {
    const from = Math.min(spot.from, size);
    const to = Math.min(spot.to, size);
    if (to > from) items.push(Decoration.mark({ class: "am-spot", attributes: { "data-spot": "" } }).range(from, to));
  }
  for (const c of changes) {
    const focus = c.id === focusedId;
    const from = Math.min(c.curFrom, size);
    const to = Math.min(c.curTo, size);
    if (c.newText && to > from) {
      items.push(
        Decoration.mark({ class: `am-ins am-ins-${originClass(c)}${focus ? " am-focus" : ""}`, attributes: { "data-change": c.id, title: originHint(c) } }).range(from, to),
      );
    }
    if (showsDeletion(c)) items.push(Decoration.widget({ widget: new DeletedWidget(c, focus), side: -1 }).range(from));
  }
  return Decoration.set(items, true);
}

export function reviewSourceExtension(docId: string): Extension {
  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setChanges)) return make(e.value.changes, e.value.focusedId, tr.state.doc.length, e.value.spot);
      return tr.docChanged ? value.map(tr.changes) : value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  const sub = ViewPlugin.fromClass(
    class {
      off: () => void;
      timer: ReturnType<typeof setTimeout> | undefined;
      constructor(readonly view: EditorView) {
        let last = useReview.getState().byDoc[docId];
        if (last?.changes.length) this.push();
        this.off = useReview.subscribe((s) => {
          const cur = s.byDoc[docId];
          if (cur !== last && (cur?.rev !== last?.rev || cur?.focusedId !== last?.focusedId || cur?.spot !== last?.spot)) this.push();
          last = cur;
        });
      }
      push() {
        queueMicrotask(() => {
          const r = useReview.getState().byDoc[docId];
          try {
            this.view.dispatch({ effects: setChanges.of({ changes: r?.changes ?? [], focusedId: r?.focusedId ?? null, spot: r?.spot }) });
          } catch {
            /* view destroyed */
          }
        });
      }
      update(u: ViewUpdate) {
        // Between rebuilds the decorations are only mapped through edits; when the document changed under
        // them (typing, the other view caught up, an outside merge) rebuild once it settles.
        if (!u.docChanged) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.push(), 220);
      }
      destroy() {
        clearTimeout(this.timer);
        this.off();
      }
    },
  );
  const click = EditorView.domEventHandlers({
    click(e) {
      const el = (e.target as HTMLElement | null)?.closest?.("[data-change]") as HTMLElement | null;
      if (el?.dataset.change) focusChange(docId, el.dataset.change);
      return false;
    },
  });
  return [field, sub, click];
}
