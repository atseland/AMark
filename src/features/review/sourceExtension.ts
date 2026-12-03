/** CodeMirror review decorations: insertions highlighted by origin, deletions as struck-through widgets. */
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { useReview } from "./store";
import { focusChange } from "./service";
import type { Change } from "./changes";
import { originClass, originHint, trimmedPreview } from "./words";
import { drawn, itemName, paintTag, proposalGhost, stackedBlocks, subscribeDrawn, tagButton, type Drawn } from "./decor";
import { partPlace, type ReviewItem } from "./items";
import { endOfWords } from "./blocks";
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

class TagWidget extends WidgetType {
  constructor(
    readonly docId: string,
    readonly item: ReviewItem,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(o: TagWidget) {
    return o.item.tag === this.item.tag && o.selected === this.selected && itemName(o.item) === itemName(this.item);
  }
  toDOM() {
    return tagButton(this.docId, this.item, this.selected);
  }
  // The same button stays (and keeps the keyboard) when only what it says changed.
  updateDOM(dom: HTMLElement) {
    if (dom.dataset.tag !== this.item.tag) return false;
    paintTag(dom as HTMLButtonElement, this.item, this.selected);
    return true;
  }
  ignoreEvent() {
    return true;
  }
}

class GhostWidget extends WidgetType {
  constructor(
    readonly docId: string,
    readonly item: Extract<ReviewItem, { kind: "proposal" }>,
    readonly part: number,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(o: GhostWidget) {
    return o.item.tag === this.item.tag && o.part === this.part && o.selected === this.selected && o.item.parts[o.part]?.newText === this.item.parts[this.part]?.newText;
  }
  toDOM() {
    return proposalGhost(this.docId, this.item, this.item.parts[this.part]!, this.part === 0, this.selected);
  }
  ignoreEvent() {
    return true;
  }
}

type Spot = { from: number; to: number } | null | undefined;

const setChanges = StateEffect.define<{ changes: Change[]; focusedId: string | null; spot: Spot; view: Drawn; docId: string }>();

function make({ changes, focusedId, spot, view, docId }: { changes: Change[]; focusedId: string | null; spot: Spot; view: Drawn; docId: string }, doc: { length: number; toString(): string; lineAt(pos: number): { from: number; to: number; number: number }; line(n: number): { from: number } }): DecorationSet {
  const size = doc.length;
  const items: Array<ReturnType<Decoration["range"]>> = [];
  const clamp = (n: number) => Math.min(n, size);
  if (spot) {
    const from = Math.min(spot.from, size);
    const to = Math.min(spot.to, size);
    if (to > from) items.push(Decoration.mark({ class: "am-spot", attributes: { "data-spot": "" } }).range(from, to));
  }
  const focused = changes.find((c) => c.id === focusedId);
  const partners = new Set([...(focused?.partners ?? []), ...(focused?.joint ?? [])]);
  for (const c of changes) {
    const focus = c.id === focusedId;
    const partner = partners.has(c.id);
    const from = Math.min(c.curFrom, size);
    const to = Math.min(c.curTo, size);
    if (c.newText && to > from) {
      items.push(
        Decoration.mark({ class: `am-ins am-ins-${originClass(c)}${focus ? " am-focus" : ""}${partner ? " am-partner" : ""}`, attributes: { "data-change": c.id, title: originHint(c) } }).range(from, to),
      );
    }
    if (showsDeletion(c)) items.push(Decoration.widget({ widget: new DeletedWidget(c, focus), side: -2 }).range(from));
  }
  if (view.open) {
    const tag = (item: ReviewItem, pos: number) => items.push(Decoration.widget({ widget: new TagWidget(docId, item, view.selected === item.id), side: -1 }).range(clamp(pos)));
    for (const item of view.items) {
      const selected = view.selected === item.id;
      if (item.kind === "change") tag(item, item.change.newText ? endOfWords(doc.toString(), item.change.curFrom, clamp(item.change.curTo)) : item.change.curFrom);
      else if (item.kind === "proposal") {
        item.parts.forEach((part, i) => {
          if (part.oldText && clamp(part.to) > clamp(part.from)) items.push(Decoration.mark({ class: "am-prop-old" }).range(clamp(part.from), clamp(part.to)));
          items.push(Decoration.widget({ widget: new GhostWidget(docId, item, i, selected), side: 1 }).range(clamp(partPlace(doc.toString(), part).to)));
        });
      } else if (item.kind === "conflict") {
        if (clamp(item.to) > clamp(item.from)) items.push(Decoration.mark({ class: `am-conflict${selected ? " am-cur" : ""}`, attributes: { "data-conflict": "" } }).range(clamp(item.from), clamp(item.to)));
        tag(item, item.to);
      }
    }
    for (const block of stackedBlocks(doc.toString(), view.items.filter((i) => i.kind === "change"))) {
      for (let line = doc.lineAt(clamp(block.from)); ; line = doc.lineAt(line.to + 1)) {
        items.push(Decoration.line({ class: "am-block-bar" }).range(line.from));
        if (line.to >= clamp(block.to) || line.to >= size) break;
      }
    }
  }
  return Decoration.set(items, true);
}

export function reviewSourceExtension(docId: string): Extension {
  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setChanges)) return make(e.value, tr.state.doc);
      return tr.docChanged ? value.map(tr.changes) : value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  const sub = ViewPlugin.fromClass(
    class {
      off: () => void;
      timer: ReturnType<typeof setTimeout> | undefined;
      queued = false;
      constructor(readonly view: EditorView) {
        let last = useReview.getState().byDoc[docId];
        if (last?.changes.length || drawn(docId).open) this.push();
        const offReview = useReview.subscribe((s) => {
          const cur = s.byDoc[docId];
          if (cur !== last && (cur?.rev !== last?.rev || cur?.focusedId !== last?.focusedId || cur?.spot !== last?.spot)) this.push();
          last = cur;
        });
        const offDrawn = subscribeDrawn(docId, () => this.push());
        this.off = () => {
          offReview();
          offDrawn();
        };
      }
      push() {
        if (this.queued) return;
        this.queued = true;
        queueMicrotask(() => {
          this.queued = false;
          const r = useReview.getState().byDoc[docId];
          try {
            this.view.dispatch({ effects: setChanges.of({ changes: r?.changes ?? [], focusedId: r?.focusedId ?? null, spot: r?.spot, view: drawn(docId), docId }) });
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
