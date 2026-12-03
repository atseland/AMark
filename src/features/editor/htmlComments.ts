/**
 * Formatted view: plain HTML comments (the author's own notes, the markers of `amark init`) are raw
 * HTML nodes shown as their text. They get a class that renders them small and muted. A decoration:
 * the document, and so the file, is not touched.
 */
import { Plugin, PluginKey, type EditorState } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { hasMarker } from "../comments/markerGrammar";

export const HTML_COMMENT_CLASS = "amark-html-comment";

const ONLY_COMMENTS = /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)+$/;

/** One or more HTML comments and nothing else, none of them a comment or change marker. */
export function isPlainHtmlComment(html: string): boolean {
  return ONLY_COMMENTS.test(html) && !hasMarker(html);
}

export function htmlCommentDecorations(state: EditorState): DecorationSet {
  const out: Decoration[] = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name === "html" && isPlainHtmlComment(String(node.attrs.value ?? ""))) {
      out.push(Decoration.node(pos, pos + node.nodeSize, { class: HTML_COMMENT_CLASS }));
    }
    return true;
  });
  return DecorationSet.create(state.doc, out);
}

const key = new PluginKey<DecorationSet>("amark-html-comments");

export const htmlCommentStyle = $prose(
  () =>
    new Plugin<DecorationSet>({
      key,
      state: {
        init: (_config, state) => htmlCommentDecorations(state),
        apply: (tr, old, _before, state) => (tr.docChanged ? htmlCommentDecorations(state) : old),
      },
      props: { decorations: (state) => key.getState(state) },
    }),
);
