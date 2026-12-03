/**
 * Review and comment shortcuts (research §4; the keys are in `app/keymap.json`). Handled in one
 * capture-phase listener so they win over the editors' own bindings.
 */
import { matches } from "../../app/keymap";
import { activeDoc } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { errorMessage } from "../../lib/ipc";
import { beginComment, stepComment } from "../comments/actions";
import { useComments } from "../comments/store";
import { dialogOpen } from "../../components/Dialog";
import { focusChange, recompute, stepChange } from "./service";
import { accept, reject } from "./decide";
import { revealChange } from "./reveal";
import { getReview } from "./store";

function advance(docId: string, index: number): void {
  const r = getReview(docId);
  if (!r) return;
  const next = r.changes[Math.min(index, r.changes.length - 1)];
  focusChange(docId, next ? next.id : null);
  revealChange(docId, next);
}

function act(kind: "accept" | "reject"): boolean {
  const d = activeDoc();
  if (!d) return false;
  recompute(d.id);
  const r = getReview(d.id);
  if (!r || !r.changes.length) return false;
  const idx = r.focusedId ? r.changes.findIndex((c) => c.id === r.focusedId) : -1;
  if (idx < 0) {
    // Nothing focused: the first press shows which change the next one acts on.
    const c = stepChange(d.id, 1);
    revealChange(d.id, c);
    return true;
  }
  try {
    if (kind === "reject") {
      // The same path as the buttons; an audit file's rejection (a commit) finishes later.
      const done = reject(d.id, r.focusedId!);
      if (done) void done.then(() => advance(d.id, idx));
      else advance(d.id, idx);
    } else {
      accept(d.id, r.focusedId!);
      advance(d.id, idx);
    }
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
  return true;
}

/**
 * Keys that change the document act only on the document: not behind a modal dialog, and not while
 * the user types in another field (the chat composer, a search box, a reason field) (A7).
 */
function documentHasTheKeys(e: KeyboardEvent): boolean {
  if (dialogOpen()) return false;
  const at = [e.target, document.activeElement].find((x): x is Element => x instanceof Element && x !== document.body);
  if (!at) return true;
  if (at.closest(".ProseMirror, .cm-editor")) return true;
  return !at.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
}

export function handleReviewKey(e: KeyboardEvent): boolean {
  if (e.isComposing) return false;
  if ((matches(e, "change_accept") || matches(e, "change_reject")) && !documentHasTheKeys(e)) return false;
  if (matches(e, "comment_new")) return beginComment(), true;
  const step = matches(e, "change_next") ? 1 : matches(e, "change_prev") ? -1 : 0;
  if (step) {
    const d = activeDoc();
    if (!d) return false;
    const c = stepChange(d.id, step);
    if (!c) useUi.getState().notify("No changes to review");
    revealChange(d.id, c);
    return true;
  }
  if (matches(e, "change_accept")) return act("accept");
  if (matches(e, "change_reject")) return act("reject");
  if (matches(e, "comment_cards")) return useComments.getState().toggleCards(), true;
  if (matches(e, "comment_markers")) return useComments.getState().toggleCollapsed(), true;
  if (matches(e, "review_list")) {
    useLayout.getState().setVisible("drawer", true);
    useLayout.getState().setDrawerTab("review");
    return true;
  }
  if (matches(e, "comment_next")) return stepComment(1), true;
  if (matches(e, "comment_prev")) return stepComment(-1), true;
  return false;
}

export function installReviewShortcuts(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (handleReviewKey(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
