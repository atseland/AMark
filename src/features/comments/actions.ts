import { activeDoc, useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { ask, commentAttachment } from "../review/ask";
import { lineOf } from "../review/blocks";
import { commentItemId } from "../review/items";
import { recompute } from "../review/service";
import { selectItem, tagFor } from "../review/session";
import { relativeTo } from "../review/toReview";
import { useUi } from "../../stores/ui";
import { flushEditors } from "../editor/formatCommands";
import { applyThroughEditor } from "../review/apply";
import { merge3 } from "../review/merge3";
import { offerUndo } from "../review/undo";
import {
  applyOps,
  nowIso,
  parseComments,
  planAdd,
  planDelete,
  planReply,
  markerRanges,
  snapOutOfCode,
  snapOutOfMarkers,
  type Comment,
  type CommentEntry,
} from "./markers";
import { getCommentBackend, reviewerName, useComments } from "./store";

function docById(docId: string) {
  return useDocuments.getState().docs.find((d) => d.id === docId);
}

export function commentsOf(docId: string): Comment[] {
  const d = docById(docId);
  return d ? parseComments(d.text) : [];
}

function backendFor(docId: string) {
  const d = docById(docId);
  return d ? getCommentBackend(docId, d.view) : undefined;
}

export function newEntry(body: string): CommentEntry {
  return { author: reviewerName(), time: nowIso(), body };
}

/** Mod-Alt-M: capture the selection of the active document and open the composer card. */
export function beginComment(docId?: string): void {
  const d = docId ? docById(docId) : activeDoc();
  if (!d) return;
  const b = getCommentBackend(d.id, d.view);
  const sel = b?.captureSelection();
  if (!sel) {
    useUi.getState().notify("Select some text to comment on first.");
    return;
  }
  if (!useComments.getState().showCards) useComments.getState().toggleCards();
  useComments.getState().setComposer({ docId: d.id, token: sel.token, quote: sel.quote });
}

export function postComment(body: string): void {
  const comp = useComments.getState().composer;
  const text = body.trim();
  if (!comp || !text) return;
  const d = docById(comp.docId);
  if (!d) return;
  const b = getCommentBackend(d.id, d.view);
  if (!b || !b.add(comp.token, newEntry(text))) {
    useUi.getState().notify("Could not place the comment there.", "error");
    return;
  }
  useComments.getState().setComposer(null);
}

/** "Also ask the agent": the comment is written into the file, and sent to the agent as a message. */
export async function postAndAsk(body: string): Promise<boolean> {
  const comp = useComments.getState().composer;
  const text = body.trim();
  if (!comp || !text) return false;
  const quote = comp.quote;
  postComment(text);
  if (useComments.getState().composer) return false; // it could not be placed (said by postComment)
  flushEditors(comp.docId);
  recompute(comp.docId);
  const d = docById(comp.docId);
  if (!d?.path) {
    useUi.getState().notify("The comment was written. Save the draft as a file to ask the agent about it.");
    return false;
  }
  const c = [...parseComments(d.text)].reverse().find((x) => x.body === text && x.author === reviewerName());
  if (!c) return false;
  const tag = tagFor(comp.docId, commentItemId(c.id)) ?? `C${c.index + 1}`;
  selectItem(comp.docId, commentItemId(c.id));
  return ask(text, commentAttachment({ tag, path: d.path, shown: relativeTo(useFolder.getState().folder, d.path), quote, line: lineOf(d.text, c.anchorFrom), comment: c }));
}

export function cancelComposer(): void {
  useComments.getState().setComposer(null);
}

export function postReply(docId: string, id: string, body: string): void {
  const text = body.trim();
  if (!text) return;
  const b = backendFor(docId);
  const c = (b?.comments() ?? commentsOf(docId)).find((x) => x.id === id);
  if (!c) return;
  if (!b?.reply(c, newEntry(text))) throw new Error("Could not add the reply.");
  useComments.getState().setReplying(docId, null);
}

/** "Resolve" removes the thread's markers and keeps the text. */
export function resolveComment(docId: string, id: string): void {
  const b = backendFor(docId);
  const c = (b?.comments() ?? commentsOf(docId)).find((x) => x.id === id);
  if (!c) return;
  if (!b?.remove(c)) throw new Error("Could not resolve the comment.");
  if (useComments.getState().focused[docId] === id) useComments.getState().setFocused(docId, null);
}

/** The Resolve button: the thread goes at once (it is part of the file's text), with a way back. */
export function resolveWithUndo(docId: string, id: string): void {
  flushEditors(docId);
  const before = docById(docId)?.text;
  resolveComment(docId, id);
  flushEditors(docId);
  const after = docById(docId)?.text;
  if (before === undefined || after === undefined || before === after) return;
  offerUndo(docId, "Comment thread resolved and removed.", () => {
    flushEditors(docId);
    const cur = docById(docId)?.text;
    if (cur === undefined) return;
    const back = cur === after ? ({ ok: true, text: before } as const) : merge3(after, cur, before);
    if (!back.ok) throw new Error("The text has changed there since, so the thread cannot be put back like this. Use ⌘Z.");
    applyThroughEditor(docId, back.text, "base");
  });
}

export function focusComment(docId: string, id: string, reveal = false): void {
  useComments.getState().setFocused(docId, id);
  useComments.getState().setPopover(docId, id);
  if (reveal) {
    const b = backendFor(docId);
    const c = (b?.comments() ?? commentsOf(docId)).find((x) => x.id === id);
    if (b && c) b.reveal(c);
  }
}

/** Ctrl-Cmd-→ / ←. */
export function stepComment(dir: 1 | -1): void {
  const d = activeDoc();
  if (!d) return;
  const list = commentsOf(d.id);
  if (!list.length) {
    useUi.getState().notify("No comments in this document.");
    return;
  }
  const cur = useComments.getState().focused[d.id];
  const idx = cur ? list.findIndex((c) => c.id === cur) : -1;
  const next = idx < 0 ? (dir === 1 ? 0 : list.length - 1) : (idx + dir + list.length) % list.length;
  if (!useComments.getState().showCards) useComments.getState().toggleCards();
  focusComment(d.id, list[next]!.id, true);
}

// ---- agent-facing text operations (work without an editor backend; marker edits are neutral for review) ----

/** Add a comment by raw text range through the editor (undoable). */
export function addCommentToText(docId: string, from: number, to: number, entry: CommentEntry): void {
  const d = docById(docId);
  if (!d) throw new Error("Document is not open.");
  const comments = parseComments(d.text);
  const ranges = markerRanges(comments);
  const safe = snapOutOfCode(d.text, snapOutOfMarkers(ranges, from), snapOutOfMarkers(ranges, to));
  const { ops } = planAdd(comments, safe.from, safe.to, entry);
  applyThroughEditor(docId, applyOps(d.text, ops), "base");
}

export function replyInText(docId: string, id: string, entry: CommentEntry): void {
  const d = docById(docId);
  const c = d && parseComments(d.text).find((x) => x.id === id);
  if (!d || !c) throw new Error(`No comment ${id}.`);
  applyThroughEditor(docId, applyOps(d.text, planReply(c, entry)), "base");
}

export function resolveInText(docId: string, id: string): void {
  const d = docById(docId);
  const c = d && parseComments(d.text).find((x) => x.id === id);
  if (!d || !c) throw new Error(`No comment ${id}.`);
  applyThroughEditor(docId, applyOps(d.text, planDelete(c)), "base");
}
