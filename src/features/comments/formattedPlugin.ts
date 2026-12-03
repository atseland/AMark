/** ProseMirror (Milkdown) side of comments: hidden markers, anchor highlight, and the editor backend. */
import { editorViewCtx } from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import { Plugin, PluginKey, type EditorState } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import { $prose } from "@milkdown/kit/utils";
import { withOrigin } from "../review/origin";
import { COMMENT_TOKEN } from "./markerGrammar";
import {
  backToFront,
  pairMarkers,
  planAdd,
  planDelete,
  planReply,
  scanMarkers,
  type Comment,
  type CommentEntry,
  type Marker,
  type MarkerOp,
} from "./markers";
import { useComments, type CommentBackend } from "./store";
import { scrollMotion } from "../../lib/motion";
import { drawn, repaintTags, subscribeDrawn, tagButton } from "../review/decor";

const MARKER_ONLY = new RegExp(`^(?:${COMMENT_TOKEN})$`);

/** Marker html nodes in document order, with ProseMirror positions. */
export function pmMarkers(doc: PmNode): Marker[] {
  const out: Marker[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "html") return true;
    const v = String(node.attrs.value ?? "");
    if (!MARKER_ONLY.test(v)) return false;
    const [m] = scanMarkers(v);
    if (m && m.from === 0 && m.to === v.length) out.push({ ...m, from: pos, to: pos + node.nodeSize });
    return false;
  });
  return out;
}

export function pmComments(doc: PmNode): Comment[] {
  return pairMarkers(pmMarkers(doc));
}

export const commentsKey = new PluginKey<DecorationSet>("amark-comments");

function build(doc: PmNode, docId: string): DecorationSet {
  const comments = pmComments(doc);
  if (!comments.length) return DecorationSet.empty;
  const focused = useComments.getState().focused[docId];
  const view = drawn(docId);
  const decos: Decoration[] = [];
  for (const c of comments) {
    const item = view.items.find((i) => i.kind === "comment" && i.comment.id === c.id);
    if (item) decos.push(Decoration.widget(c.anchorTo, () => tagButton(docId, item, view.selected === item.id), { side: -1, key: `tag-${item.tag}`, marks: [], stopEvent: () => true, ignoreSelection: true }));
    for (const t of c.tokens) decos.push(Decoration.node(t.from, t.to, { class: "am-marker" }));
    if (c.anchorTo > c.anchorFrom) {
      decos.push(
        Decoration.inline(c.anchorFrom, c.anchorTo, {
          class: `am-anchor${focused === c.id ? " am-anchor-focus" : ""}`,
          "data-am-c": c.id,
        }),
      );
    }
  }
  return DecorationSet.create(doc, decos);
}

export function commentsFormattedPlugin(docId: string) {
  return $prose(
    () =>
      new Plugin<DecorationSet>({
        key: commentsKey,
        state: {
          init: (_c, state) => build(state.doc, docId),
          apply: (tr, old, _o, state) => (tr.docChanged || tr.getMeta(commentsKey) ? build(state.doc, docId) : old),
        },
        props: {
          decorations: (state) => commentsKey.getState(state),
          // A click on a highlighted anchor focuses its thread; in a narrow pane that opens its card as a popover.
          handleDOMEvents: {
            click: (_v, e) => {
              const el = (e.target as HTMLElement | null)?.closest?.("[data-am-c]") as HTMLElement | null;
              if (el?.dataset.amC) {
                useComments.getState().setFocused(docId, el.dataset.amC);
                useComments.getState().setPopover(docId, el.dataset.amC);
              }
              return false;
            },
          },
        },
        view: (view: EditorView) => {
          const redraw = () =>
            queueMicrotask(() => {
              if (view.isDestroyed) return;
              view.dispatch(view.state.tr.setMeta(commentsKey, true));
              repaintTags(view.dom, docId);
            });
          const offFocus = useComments.subscribe((s, p) => {
            if (s.focused[docId] !== p.focused[docId]) redraw();
          });
          const offDrawn = subscribeDrawn(docId, redraw);
          if (drawn(docId).items.length) redraw();
          return {
            destroy: () => {
              offFocus();
              offDrawn();
            },
          };
        },
      }),
  );
}

export function makeFormattedCommentBackend(getView: () => EditorView): CommentBackend {
  const comments = () => pmComments(getView().state.doc);
  const run = (ops: MarkerOp[]) => {
    const view = getView();
    const html = view.state.schema.nodes.html;
    if (!html) return false;
    let tr = view.state.tr;
    for (const o of backToFront(ops)) {
      // A reply takes the marks of the marker it follows: inside bold or a link, an unmarked node
      // would be written outside it, and a reply with text before it in the file is no reply.
      if (o.type === "insert") tr = tr.insert(o.at, html.create({ value: o.marker }, null, o.kind === "reply" ? tr.doc.resolve(o.at).nodeBefore?.marks : undefined));
      else tr = tr.delete(o.from, o.to);
    }
    withOrigin("base", () => view.dispatch(tr));
    return true;
  };
  return {
    comments,
    captureSelection: () => {
      const { from, to, empty } = getView().state.selection;
      if (empty) return null;
      return { token: { from, to }, quote: getView().state.doc.textBetween(from, Math.min(to, from + 200), " ") };
    },
    add: (token: unknown, entry: CommentEntry) => {
      const t = token as { from: number; to: number };
      const { ops, span } = planAdd(comments(), t.from, t.to, entry);
      if (span.to <= span.from) return false;
      return run(ops);
    },
    reply: (c, entry) => run(planReply(c, entry)),
    remove: (c) => run(planDelete(c)),
    anchorTop: (c) => {
      try {
        return getView().coordsAtPos(Math.min(c.anchorFrom, getView().state.doc.content.size)).top;
      } catch {
        return null;
      }
    },
    reveal: (c) => {
      const view = getView();
      const el = view.dom.querySelector(`[data-am-c="${c.id}"]`);
      if (el) el.scrollIntoView({ block: "center", behavior: scrollMotion() });
    },
  };
}

export function viewFromCtx(ctx: Ctx): EditorView {
  return ctx.get(editorViewCtx);
}

export type { EditorState };
