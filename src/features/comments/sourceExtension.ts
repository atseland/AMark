/** CodeMirror side of comments: dimmed (or collapsed) markers, anchor highlight, and the editor backend. */
import { RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { withOrigin } from "../review/origin";
import {
  markerRanges,
  parseComments,
  planAdd,
  planDelete,
  planReply,
  snapOutOfCode,
  snapOutOfMarkers,
  type Comment,
  type CommentEntry,
  type MarkerOp,
} from "./markers";
import { useComments, type CommentBackend } from "./store";
import { drawn, subscribeDrawn } from "../review/decor";

const refresh = StateEffect.define<null>();

class ChipWidget extends WidgetType {
  constructor(
    readonly title: string,
    readonly kind: "open" | "end",
    readonly id: string,
    readonly tag: string,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(o: ChipWidget) {
    return o.title === this.title && o.kind === this.kind && o.id === this.id && o.tag === this.tag && o.selected === this.selected;
  }
  toDOM() {
    const s = document.createElement("span");
    if (this.kind === "end") {
      s.className = "cm-am-chip-end";
      return s;
    }
    // The comment's tag, and the marker as it is in the file, shown short and muted.
    const chip = document.createElement("span");
    chip.className = "cm-am-chip am-tag am-tag-comment";
    chip.textContent = this.tag;
    chip.title = this.title;
    chip.dataset.amC = this.id;
    chip.dataset.amChip = "";
    chip.tabIndex = 0;
    chip.setAttribute("role", "button");
    chip.setAttribute("aria-pressed", String(this.selected));
    chip.setAttribute("aria-label", `Open comment ${this.tag}. ${this.title}`);
    const note = document.createElement("span");
    note.className = "cm-am-marker-note";
    note.setAttribute("aria-hidden", "true");
    note.textContent = "<!--amark: …-->";
    s.append(chip, note);
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

interface Built {
  decorations: DecorationSet;
  /** Only the markers and chips: the cursor skips them, never the commented text. */
  atomic: DecorationSet;
}

function build(state: { doc: { toString(): string } }, docId: string): Built {
  const text = state.doc.toString();
  const comments = parseComments(text);
  if (!comments.length) return { decorations: Decoration.none, atomic: Decoration.none };
  const { collapsed } = useComments.getState();
  const focused = useComments.getState().focused[docId];
  const items: Array<{ from: number; to: number; deco: Decoration; atomic: boolean }> = [];
  comments.forEach((c, i) => {
    const title = `${c.author ?? "Anonymous"}: ${c.body}${c.replies.length ? `  (+${c.replies.length} replies)` : ""}`;
    if (c.anchorTo > c.anchorFrom) {
      items.push({
        from: c.anchorFrom,
        to: c.anchorTo,
        deco: Decoration.mark({ class: `cm-am-anchor${focused === c.id ? " cm-am-anchor-focus" : ""}`, attributes: { "data-am-c": c.id } }),
        atomic: false,
      });
    }
    const tag = drawn(docId).items.find((x) => x.kind === "comment" && x.comment.id === c.id)?.tag ?? `C${i + 1}`;
    if (collapsed) {
      items.push({ from: c.open.from, to: c.tokens[c.tokens.length - 2]!.to, deco: Decoration.replace({ widget: new ChipWidget(title, "open", c.id, tag, focused === c.id) }), atomic: true });
      items.push({ from: c.end.from, to: c.end.to, deco: Decoration.replace({ widget: new ChipWidget(title, "end", c.id, tag, false) }), atomic: true });
    } else {
      for (const t of c.tokens) items.push({ from: t.from, to: t.to, deco: Decoration.mark({ class: "cm-am-marker" }), atomic: true });
    }
  });
  // Open marker and replies are adjacent: the collapsed chip covers open..last reply (tokens minus end).
  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const all = new RangeSetBuilder<Decoration>();
  const atomic = new RangeSetBuilder<Decoration>();
  for (const it of items) {
    all.add(it.from, it.to, it.deco);
    if (it.atomic) atomic.add(it.from, it.to, it.deco);
  }
  return { decorations: all.finish(), atomic: atomic.finish() };
}

/** A click on a chip or on commented text (or Enter on a chip) opens the thread's card. */
function openThread(docId: string, target: EventTarget | null, fromKeys: boolean): boolean {
  const el = (target as HTMLElement | null)?.closest?.("[data-am-c]") as HTMLElement | null;
  const id = el?.dataset.amC;
  if (!id || (fromKeys && el.dataset.amChip === undefined)) return false;
  useComments.getState().setFocused(docId, id);
  useComments.getState().setPopover(docId, id);
  if (fromKeys) setTimeout(() => document.querySelector<HTMLElement>(`[data-panel="margin"] [data-comment-card="${id}"], [data-doc="${docId}"] [data-comment-card="${id}"]`)?.focus(), 80);
  return true;
}

export function commentsSourceExtension(docId: string): Extension {
  const field = StateField.define<Built>({
    create: (state) => build(state, docId),
    update(value, tr) {
      if (tr.docChanged || tr.effects.some((e) => e.is(refresh))) return build(tr.state, docId);
      return value;
    },
    provide: (f) => [EditorView.decorations.from(f, (v) => v.decorations), EditorView.atomicRanges.of((view) => view.state.field(f).atomic)],
  });
  const sub = ViewPlugin.fromClass(
    class {
      off: () => void;
      gone = false;
      constructor(view: EditorView) {
        const redraw = () =>
          queueMicrotask(() => {
            if (!this.gone) view.dispatch({ effects: refresh.of(null) });
          });
        const offComments = useComments.subscribe((s, p) => {
          if (s.collapsed !== p.collapsed || s.focused[docId] !== p.focused[docId]) redraw();
        });
        const offDrawn = subscribeDrawn(docId, redraw);
        this.off = () => {
          this.gone = true;
          offComments();
          offDrawn();
        };
      }
      destroy() {
        this.off();
      }
    },
  );
  const open = EditorView.domEventHandlers({
    click: (e) => {
      openThread(docId, e.target, false);
      return false;
    },
    keydown: (e) => {
      if (e.key !== "Enter" && e.key !== " ") return false;
      if (!openThread(docId, e.target, true)) return false;
      e.preventDefault();
      return true;
    },
  });
  return [field, sub, open];
}

export function makeSourceCommentBackend(view: EditorView): CommentBackend {
  const comments = () => parseComments(view.state.doc.toString());
  const dispatchOps = (ops: MarkerOp[]) => {
    const changes = ops.map((o) => (o.type === "insert" ? { from: o.at, insert: o.marker } : { from: o.from, to: o.to }));
    withOrigin("base", () => view.dispatch({ changes, userEvent: "input.comment" }));
    return true;
  };
  return {
    comments,
    captureSelection: () => {
      const s = view.state.selection.main;
      if (s.empty) return null;
      return { token: { from: s.from, to: s.to }, quote: view.state.sliceDoc(s.from, Math.min(s.to, s.from + 200)) };
    },
    add: (token: unknown, entry: CommentEntry) => {
      const t = token as { from: number; to: number };
      const text = view.state.doc.toString();
      const cs = parseComments(text);
      const ranges = markerRanges(cs);
      const safe = snapOutOfCode(text, snapOutOfMarkers(ranges, t.from), snapOutOfMarkers(ranges, t.to));
      const { ops, span } = planAdd(cs, safe.from, safe.to, entry);
      if (span.to <= span.from) return false;
      return dispatchOps(ops);
    },
    reply: (c: Comment, entry: CommentEntry) => dispatchOps(planReply(c, entry)),
    remove: (c: Comment) => dispatchOps(planDelete(c)),
    anchorTop: (c: Comment) => {
      // Exact for rendered text; the height-map estimate otherwise (also while the view is between
      // layouts and cannot measure).
      const pos = Math.min(c.anchorFrom, view.state.doc.length);
      try {
        const at = view.coordsAtPos(pos);
        if (at) return at.top;
      } catch {
        /* measured below */
      }
      return view.documentTop + view.lineBlockAt(pos).top;
    },
    reveal: (c: Comment) => {
      view.dispatch({
        selection: { anchor: c.anchorFrom },
        effects: EditorView.scrollIntoView(c.anchorFrom, { y: "center" }),
      });
    },
  };
}
