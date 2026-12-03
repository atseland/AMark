/**
 * Review and comment shortcuts (research §4; the keys are in `app/keymap.json`). Handled in one
 * capture-phase listener so they win over the editors' own bindings.
 */
import { matches } from "../../app/keymap";
import { activeDoc } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useMargin } from "../margin/store";
import { useUi } from "../../stores/ui";
import { errorMessage } from "../../lib/ipc";
import { beginComment, stepComment } from "../comments/actions";
import { useComments } from "../comments/store";
import { dialogOpen } from "../../components/Dialog";
import { recompute } from "./service";
import { accept, reject } from "./decide";
import { revealItem } from "./reveal";
import { stepItem } from "./ReviewBar";
import { decidableItems, getSession, selectedId, selectItem } from "./session";
import { getReview } from "./store";
import { stepFile } from "./toReview";
import { READING_VERSION, viewingVersion } from "../versions/store";

/** After a decision: on to the item that now stands where the decided one did. */
function advance(docId: string, index: number): void {
  const list = decidableItems(getSession(docId)?.items ?? []);
  const next = list[Math.min(index, list.length - 1)];
  selectItem(docId, next ? next.id : null);
  revealItem(docId, next);
}

/** The card of a proposal is where its checks live: the key presses its button. */
function pressInCard(itemId: string, testId: string): boolean {
  const button = document.querySelector<HTMLButtonElement>(`[data-item="${itemId}"] [data-testid="${testId}"], [data-testid="item-popover"] [data-testid="${testId}"], [data-lane-card="${itemId}"] [data-testid="${testId}"]`);
  if (!button || button.disabled) return false;
  button.click();
  return true;
}

function act(kind: "accept" | "reject"): boolean {
  const d = activeDoc();
  if (!d) return false;
  recompute(d.id);
  const r = getReview(d.id);
  const list = decidableItems(getSession(d.id)?.items ?? []);
  if (!r || !list.length) return false;
  const chosen = selectedId(d.id);
  const idx = list.findIndex((i) => i.id === chosen);
  if (idx < 0) {
    // Nothing selected: the first press shows which item the next one acts on.
    stepItem(d.id, 1);
    return true;
  }
  const item = list[idx]!;
  try {
    if (item.kind === "change") {
      if (kind === "reject") {
        // The same path as the buttons; an audit file's rejection (a commit) finishes later.
        const done = reject(d.id, item.change.id);
        if (done) void done.then(() => advance(d.id, idx));
        else advance(d.id, idx);
      } else {
        accept(d.id, item.change.id);
        advance(d.id, idx);
      }
    } else if (item.kind === "proposal") {
      if (!pressInCard(item.id, kind === "accept" ? "proposal-accept" : "proposal-reject")) useUi.getState().notify("Decide this proposal on its card in the margin.");
    } else useUi.getState().notify("A conflict is decided on its card: choose one of the two versions.");
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
  return true;
}

/**
 * Keys that change the document act only on the document: not behind a modal dialog, and not while
 * the user types in another field (the chat composer, a search box, a reason field) (A7).
 */
function documentHasTheKeys(e?: KeyboardEvent): boolean {
  if (dialogOpen()) return false;
  const at = [e?.target, document.activeElement].find((x): x is Element => x instanceof Element && x !== document.body);
  if (!at) return true;
  if (at.closest(".ProseMirror, .cm-editor")) return true;
  return !at.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
}

/** The review and comment commands, in the order an event is matched against them. */
export const REVIEW_COMMANDS = [
  "comment_new",
  "file_next",
  "file_prev",
  "change_next",
  "change_prev",
  "change_accept",
  "change_reject",
  "comment_cards",
  "comment_markers",
  "review_list",
  "comment_next",
  "comment_prev",
] as const;
export type ReviewCommand = (typeof REVIEW_COMMANDS)[number];

export function isReviewCommand(id: string): id is ReviewCommand {
  return (REVIEW_COMMANDS as readonly string[]).includes(id);
}

/**
 * Runs one review or comment command, from a key or from the menu. False when it does not apply
 * where the keyboard is (a key is then left to whatever else handles it).
 */
export function runReviewCommand(id: ReviewCommand, e?: KeyboardEvent): boolean {
  if ((id === "change_accept" || id === "change_reject") && !documentHasTheKeys(e)) return false;
  // An old version is on screen: deciding or commenting would act on the live text behind it.
  if ((id === "change_accept" || id === "change_reject" || id === "comment_new") && viewingVersion(activeDoc()?.id)) {
    useUi.getState().notify(READING_VERSION);
    return true;
  }
  switch (id) {
    case "comment_new":
      return beginComment(), true;
    case "file_next":
    case "file_prev":
      if (dialogOpen()) return false;
      return stepFile(id === "file_next" ? 1 : -1), true;
    case "change_next":
    case "change_prev": {
      const d = activeDoc();
      if (!d) return false;
      if (!stepItem(d.id, id === "change_next" ? 1 : -1)) useUi.getState().notify("No changes to review");
      return true;
    }
    case "change_accept":
      return act("accept");
    case "change_reject":
      return act("reject");
    case "comment_cards":
      return useComments.getState().toggleCards(), true;
    case "comment_markers":
      return useComments.getState().toggleCollapsed(), true;
    case "review_list":
      useLayout.getState().setVisible("margin", true);
      useMargin.getState().setChanges(true);
      return true;
    case "comment_next":
      return stepComment(1), true;
    case "comment_prev":
      return stepComment(-1), true;
  }
}

export function handleReviewKey(e: KeyboardEvent): boolean {
  if (e.isComposing) return false;
  const id = REVIEW_COMMANDS.find((c) => matches(e, c));
  return id ? runReviewCommand(id, e) : false;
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
