/** One-line hooks used by the editor components so review and comments stay out of their code. */
import type { Editor } from "@milkdown/kit/core";
import type { EditorView as PmView } from "@milkdown/kit/prose/view";
import type { EditorView as CmView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { commentsFormattedPlugin, makeFormattedCommentBackend } from "../comments/formattedPlugin";
import { commentsSourceExtension, makeSourceCommentBackend } from "../comments/sourceExtension";
import { registerCommentBackend } from "../comments/store";
import { reviewFormattedPlugin } from "./formattedPlugin";
import { reviewSourceExtension } from "./sourceExtension";

/** Milkdown: comment markers (hidden, anchors highlighted) and review decorations. Call before `create()`. */
export function installFormattedReview(editor: Editor, docId: string): void {
  editor.use(commentsFormattedPlugin(docId)).use(reviewFormattedPlugin(docId));
}

/** Milkdown: expose the comment operations of this editor. Returns the unregister function. */
export function registerFormattedReview(docId: string, getView: () => PmView): () => void {
  return registerCommentBackend(docId, "formatted", makeFormattedCommentBackend(getView));
}

/** CodeMirror extensions for comments and review. */
export function sourceReviewExtensions(docId: string): Extension[] {
  return [commentsSourceExtension(docId), reviewSourceExtension(docId)];
}

export function registerSourceReview(docId: string, view: CmView): () => void {
  return registerCommentBackend(docId, "source", makeSourceCommentBackend(view));
}

export function chain(...fns: Array<() => void>): () => void {
  return () => fns.forEach((f) => f());
}
