/**
 * Formatted view: AMark citation references and definitions are the GFM footnote nodes with an
 * `amark-…` label. Decorations give them a number, a status glyph, an accessible name and a tooltip, and hide the
 * definition's `amark-cite` comment (bookkeeping; the Source view shows it); the document, and so
 * the file, is not touched. A click on a reference, or on the number in front of its footnote
 * (Mod-click anywhere in the footnote), opens the source viewer; the footnote's text stays editable.
 */
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import { $prose } from "@milkdown/kit/utils";
import { isCiteComment } from "./citations";
import { markOf, openCitation } from "./marks";
import { citationNumbers, citationsOf, useCitations } from "./store";
import { useSources } from "./status";
import "./citations.css";

interface Mark {
  label: string;
  n: number;
  source: string;
  status: string;
  title: string;
}

function marksFor(docId: string): Map<string, Mark> {
  const list = citationsOf(docId);
  const numbers = citationNumbers(list);
  return new Map(
    list.map((c) => {
      const key = c.label.toLowerCase();
      return [key, { label: c.label, n: numbers.get(key)!, source: c.source_id, ...markOf(c) }];
    }),
  );
}

const COMMENT_CLASS = "amark-cite-comment";

/** Hides the first comment of a definition (at `pos`) that names the citation's source. */
function hideComment(definition: PmNode, pos: number, source: string): Decoration[] {
  let out: Decoration[] = [];
  definition.descendants((node, at, parent) => {
    if (out.length || node.type.name !== "html" || !isCiteComment(String(node.attrs.value ?? ""), source)) return !out.length;
    const from = pos + 1 + at;
    out = [Decoration.node(from, from + node.nodeSize, { class: COMMENT_CLASS }, { citeComment: true })];
    // A paragraph of its own (a wrapped footnote) takes no line either.
    if (parent && parent !== definition && parent.childCount === 1) out.push(Decoration.node(from - 1, from + node.nodeSize + 1, { class: "amark-cite-comment-line" }));
    return false;
  });
  return out;
}

/**
 * The caret next to a hidden comment: Backspace and Delete must not remove what cannot be seen, so
 * the caret steps over it first and the key then acts on the visible text.
 */
function stepOverComment(state: EditorState, decorations: DecorationSet, key: string): TextSelection | null {
  const { selection } = state;
  if ((key !== "Backspace" && key !== "Delete") || !selection.empty) return null;
  const back = key === "Backspace";
  const node = back ? selection.$from.nodeBefore : selection.$from.nodeAfter;
  if (!node) return null;
  const from = back ? selection.from - node.nodeSize : selection.from;
  const hidden = decorations.find(from, from + node.nodeSize, (spec) => spec.citeComment === true).some((d) => d.from === from);
  return hidden ? TextSelection.create(state.doc, back ? from : from + node.nodeSize) : null;
}

export function citationDecorations(doc: PmNode, marks: Map<string, Mark>): DecorationSet {
  if (!marks.size) return DecorationSet.empty;
  const out: Decoration[] = [];
  doc.descendants((node, pos) => {
    const ref = node.type.name === "footnote_reference";
    if (!ref && node.type.name !== "footnote_definition") return true;
    const m = marks.get(String(node.attrs.label ?? "").toLowerCase());
    if (m) {
      out.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: `amark-cite ${ref ? "amark-cite-ref" : "amark-cite-def"} amark-cite-${m.status}`,
          "data-cite": m.label,
          "data-cite-n": `[${m.n}]`,
          "aria-label": `Citation ${m.n}: ${m.status}`,
          // A reference is reached with the arrow keys (it is selected) or Tab, and opens with Enter.
          ...(ref ? { role: "doc-noteref", tabindex: "0", "aria-keyshortcuts": "Enter" } : {}),
          style: `--cite-n: "[${m.n}]"`,
          title: m.title,
        }),
      );
      if (!ref) out.push(...hideComment(node, pos, m.source));
    }
    return !ref;
  });
  return DecorationSet.create(doc, out);
}

function citationFor(docId: string, label: string) {
  return citationsOf(docId).find((c) => c.label.toLowerCase() === label.toLowerCase());
}

/**
 * The citation Enter means: the mark that has the keyboard, or the reference the arrow keys have
 * selected. Next to a reference, Enter starts a new line as it always does.
 */
function entered(docId: string, view: EditorView, e: KeyboardEvent) {
  if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing) return undefined;
  const focused = e.target instanceof Element && e.target !== view.dom ? e.target.closest("[data-cite]") : null;
  if (focused) return citationFor(docId, focused.getAttribute("data-cite")!);
  const selected = view.state.selection instanceof NodeSelection ? view.state.selection.node : null;
  return selected?.type.name === "footnote_reference" ? citationFor(docId, String(selected.attrs.label ?? "")) : undefined;
}

/** The citation a click means, if it means one. */
function hit(docId: string, e: MouseEvent) {
  if (e.button !== 0) return undefined;
  const target = e.target as Element | null;
  const el = target?.closest?.("[data-cite]");
  if (!el) return undefined;
  if (el.classList.contains("amark-cite-def") && !e.metaKey && target!.closest("dt") === null) return undefined;
  const label = el.getAttribute("data-cite")!.toLowerCase();
  return citationsOf(docId).find((c) => c.label.toLowerCase() === label);
}

export function citationMarks(docId: string) {
  const key = new PluginKey<DecorationSet>("amark-citations");
  return $prose(
    () =>
      new Plugin<DecorationSet>({
        key,
        state: {
          init: (_c, state) => citationDecorations(state.doc, marksFor(docId)),
          apply: (tr, old, _before, state) => (tr.docChanged || tr.getMeta(key) ? citationDecorations(state.doc, marksFor(docId)) : old),
        },
        view: (view: EditorView) => {
          let shown = JSON.stringify([...marksFor(docId).values()]);
          let queued = false;
          let gone = false;
          const check = () => {
            if (queued) return;
            queued = true;
            queueMicrotask(() => {
              queued = false;
              if (gone) return;
              const next = JSON.stringify([...marksFor(docId).values()]);
              if (next === shown) return;
              shown = next;
              view.dispatch(view.state.tr.setMeta(key, true));
            });
          };
          const offCitations = useCitations.subscribe((s, p) => s.byDoc[docId] !== p.byDoc[docId] && check());
          const offSources = useSources.subscribe(() => useCitations.getState().byDoc[docId] && check());
          check();
          return {
            destroy: () => {
              gone = true;
              offCitations();
              offSources();
            },
          };
        },
        props: {
          decorations: (state) => key.getState(state),
          handleKeyDown: (view, e) => {
            const over = stepOverComment(view.state, key.getState(view.state) ?? DecorationSet.empty, e.key);
            if (over) view.dispatch(view.state.tr.setSelection(over));
            return false;
          },
          handleDOMEvents: {
            keydown: (view, e) => {
              const c = entered(docId, view, e);
              if (!c) return false;
              e.preventDefault();
              openCitation(c);
              return true;
            },
            mousedown: (_v, e) => {
              if (!hit(docId, e)) return false;
              e.preventDefault();
              return true;
            },
            click: (_v, e) => {
              const c = hit(docId, e);
              if (!c) return false;
              e.preventDefault();
              openCitation(c);
              return true;
            },
          },
        },
      }),
  );
}
