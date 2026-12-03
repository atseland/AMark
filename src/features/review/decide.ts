/**
 * What the user's review controls do (the drawer, the change bar and the shortcuts all come here, so
 * that one label has one outcome): rejecting goes through `rejectAudit` for audit files, bulk actions
 * say what they did and offer Undo where it can be offered.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { rejectAudit, type RejectOutcome } from "./auditService";
import { refreshStatus, useProposals } from "../proposals/store";
import type { Change } from "./changes";
import { acceptAll, acceptChange, hasOutsideText, rejectAll, rejectChange, restoreBaseline, restoreReverted, reviewMoment, setBaseline } from "./service";
import { getReview } from "./store";
import { offerUndo } from "./undo";

const notify = (m: string, kind?: "error", keep?: boolean) => useUi.getState().notify(m, kind, { keep });
const fail = (e: unknown) => notify(errorMessage(e), "error");
export const changeWord = (n: number) => `${n} change${n === 1 ? "" : "s"}`;

/** The reason typed for a rejection in audit mode, shared by the drawer and the change bar. */
export const useRejectReason = create<{ byDoc: Record<string, string> }>(() => ({ byDoc: {} }));
export const setRejectReason = (docId: string, reason: string) => useRejectReason.setState((s) => ({ byDoc: { ...s.byDoc, [docId]: reason } }));

export function outcomeText(o: RejectOutcome): string {
  if (o.committed) return `Rejected ${changeWord(o.count)} and committed it (${o.committed}).`;
  if (o.count === 0) return `Nothing was rejected: ${o.why}`;
  return `Rejected ${changeWord(o.count)} in the editor only, not committed: ${o.why}.`;
}

/** What the review list says instead of Accept / Reject for outside text that is not approved. */
export const DECIDE_IN_BANNER = "This text came from outside AMark and is not approved: use “Approve this text” or “Revert to approved” in the banner above the document.";

/**
 * Outside text in a file whose approved text it is not (`propose` / `comment`, the "not approved"
 * banner is up) is decided in that banner, not in the review list: Accept here would only move the
 * review baseline and leave the file unapproved, Reject would revert to the review baseline instead
 * of the approved text (N2-09). With `c`: is this change such text; without: is any listed change.
 * Approve in the banner accepts the outside text in the review as well (`acceptOutside`); Revert to
 * approved puts the approved text back, which takes the outside text out of the list.
 */
export function needsApproval(docId: string, c?: Change): boolean {
  const r = getReview(docId);
  if (!r || useProposals.getState().status[r.path]?.state !== "unapproved") return false;
  return c ? hasOutsideText(c) : r.changes.some(hasOutsideText);
}

/** Said when the approval state could not be looked up: an agent's accept is refused then (fail closed). */
export const APPROVAL_UNKNOWN = "The approval state of this file could not be checked, and it has text written outside AMark; accepting is refused. Try again in a moment.";

/**
 * `needsApproval` for callers that are not the user (the agent bridge, F5-4): the cached approval
 * state can lag behind an outside write, so when outside text is listed the state is looked up
 * again before deciding. A failed lookup refuses (throws `APPROVAL_UNKNOWN`).
 */
export async function needsApprovalFresh(docId: string, c?: Change): Promise<boolean> {
  const r = getReview(docId);
  if (!r || !r.changes.some(hasOutsideText)) return false;
  const cached = needsApproval(docId, c);
  const st = await refreshStatus(r.path);
  if (!st) throw new Error(APPROVAL_UNKNOWN);
  const outside = c ? hasOutsideText(c) : true;
  // Any mode: the agent is refused whenever the backend has the file as not approved (the user can still decide).
  return cached || (outside && st.state === "unapproved");
}

function heldForBanner(docId: string, target: string | "all"): boolean {
  const r = getReview(docId);
  const c = target === "all" ? undefined : r?.changes.find((x) => x.id === target);
  if (target !== "all" && !c) return false; // a stale id is refused by the service with its own message
  if (!needsApproval(docId, c)) return false;
  notify(target === "all" ? `Some changes came from outside AMark and are not approved. Approve or revert them in the banner above the document first.` : DECIDE_IN_BANNER, "error");
  return true;
}

/**
 * Accepts one change and offers Undo (N2-03). In audit mode the last accepted change moves the
 * reviewed mark, which cannot be moved back, so that one gets no Undo.
 */
export function accept(docId: string, changeId: string): void {
  try {
    if (heldForBanner(docId, changeId)) return;
    const was = reviewMoment(docId);
    acceptChange(docId, changeId);
    if (was.audit && getReview(docId)?.changes.length === 0) return;
    offerUndo(docId, "Accepted 1 change.", () => restoreBaseline(docId, was));
  } catch (e) {
    fail(e);
  }
}

/**
 * Rejects one change or all of them. Audit files: revert and commit where that can be done (the
 * outcome is always said). Others: the text is reverted; "all" offers Undo.
 */
export function reject(docId: string, target: string | "all"): void | Promise<void> {
  try {
    if (heldForBanner(docId, target)) return;
    if (getReview(docId)?.audit) {
      return rejectAudit(docId, target, (useRejectReason.getState().byDoc[docId] ?? "").trim()).then((o) => {
        // The reason belonged to this rejection, committed or not (N2-07); kept only when nothing was rejected.
        if (o.count > 0) setRejectReason(docId, "");
        // Reverted but not committed is a state the user has to know about: it stays until dismissed.
        notify(outcomeText(o), o.count === 0 ? "error" : undefined, !o.committed && o.count > 0);
      }, fail);
    }
    if (target !== "all") {
      rejectChange(docId, target);
      return;
    }
    const was = reviewMoment(docId);
    const n = rejectAll(docId);
    const after = reviewMoment(docId).text;
    offerUndo(docId, `Reverted ${changeWord(n)}.`, () => restoreReverted(docId, was, after));
  } catch (e) {
    fail(e);
  }
}

/** Accept all. In audit mode the reviewed pointer moves with it and there is no way back: ask first. */
export function acceptEverything(docId: string): void {
  try {
    if (heldForBanner(docId, "all")) return;
    const was = reviewMoment(docId);
    const n = acceptAll(docId);
    if (!was.audit) offerUndo(docId, `Accepted ${changeWord(n)}.`, () => restoreBaseline(docId, was));
    else notify(`Accepted ${changeWord(n)} and marked everything committed as reviewed.`);
  } catch (e) {
    fail(e);
  }
}

/** "Compare with: this moment": the current text becomes the baseline. */
export function compareFromNow(docId: string): void {
  try {
    const was = reviewMoment(docId);
    setBaseline(docId, was.text);
    offerUndo(docId, "Comparing from this moment on.", () => restoreBaseline(docId, was));
  } catch (e) {
    fail(e);
  }
}
